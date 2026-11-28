<?php
/**
 * Member Profile API (for member portal & front-desk view)
 *
 * Access rules:
 * - Unauthenticated callers -> 401
 * - Logged-in member ('role' === 'member') -> strictly their own profile only (403 on other codes/IDs)
 * - Admin / Staff -> any profile within their allowed section (men / women / both)
 */

require_once __DIR__ . '/../config/config.php';
require_once __DIR__ . '/../config/database.php';
require_once __DIR__ . '/../app/helpers/AuthHelper.php';
require_once __DIR__ . '/../app/models/Member.php';
require_once __DIR__ . '/../app/models/Attendance.php';
require_once __DIR__ . '/../app/models/Payment.php';

if (session_status() === PHP_SESSION_NONE) {
    @session_start();
}

$sessionRole = $_SESSION['role'] ?? null;
$sessionMemberId = (int)($_SESSION['member_id'] ?? 0);
$sessionMemberCode = trim((string)($_SESSION['member_code'] ?? ''));
$sessionMemberGender = (($_SESSION['member_gender'] ?? 'men') === 'women') ? 'women' : 'men';
$allowedStaffSection = AuthHelper::allowedSection();

// Release session lock immediately to prevent blocking concurrent requests
if (session_status() === PHP_SESSION_ACTIVE) {
    session_write_close();
}

header('Content-Type: application/json');

if (!in_array($sessionRole, ['admin', 'staff', 'member'], true)) {
    http_response_code(401);
    echo json_encode(['success' => false, 'message' => 'Unauthorized. Please sign in.']);
    exit;
}

$method = $_SERVER['REQUEST_METHOD'];
$action = $_GET['action'] ?? '';
$memberCode = trim((string)($_GET['code'] ?? ''));
$memberId = filter_var($_GET['member_id'] ?? null, FILTER_VALIDATE_INT, ['options' => ['min_range' => 1]]);

try {
    $database = new Database();
    $db = $database->getConnection();

    $memberMen = new Member($db, 'men');
    $memberWomen = new Member($db, 'women');

    $member = null;
    $gender = null;

    if ($sessionRole === 'member') {
        if ($sessionMemberCode === '' && $sessionMemberId <= 0) {
            http_response_code(401);
            echo json_encode(['success' => false, 'message' => 'Member session expired. Please sign in again.']);
            exit;
        }
        if ($memberCode !== '' && $sessionMemberCode !== '' && strcasecmp($memberCode, $sessionMemberCode) !== 0) {
            http_response_code(403);
            echo json_encode(['success' => false, 'message' => 'Access denied: you can only view your own profile.']);
            exit;
        }
        if ($memberId && $sessionMemberId > 0 && (int)$memberId !== $sessionMemberId) {
            http_response_code(403);
            echo json_encode(['success' => false, 'message' => 'Access denied: you can only view your own profile.']);
            exit;
        }

        $gender = $sessionMemberGender;
        $memberModel = $gender === 'women' ? $memberWomen : $memberMen;
        $member = $sessionMemberCode !== ''
            ? $memberModel->getByCode($sessionMemberCode)
            : $memberModel->getById($sessionMemberId);
    } else {
        // Admin or Staff lookup
        if ($memberCode !== '') {
            $member = $memberMen->getByCode($memberCode);
            $gender = 'men';

            if (!$member) {
                $member = $memberWomen->getByCode($memberCode);
                $gender = 'women';
            }
        } elseif ($memberId) {
            $member = $memberMen->getById($memberId);
            $gender = 'men';

            if (!$member) {
                $member = $memberWomen->getById($memberId);
                $gender = 'women';
            }
        }

        if ($member && ($allowedStaffSection === 'men' || $allowedStaffSection === 'women') && $gender !== $allowedStaffSection) {
            http_response_code(403);
            echo json_encode(['success' => false, 'message' => 'Access denied for this section.']);
            exit;
        }
    }

    if ($member && isset($member['id']) && $gender) {
        try {
            $memberModel = $gender === 'women' ? $memberWomen : $memberMen;
            $memberModel->syncActivityStatus((int)$member['id']);
            $member = $memberModel->getById((int)$member['id']);
        } catch (Throwable $e) {
            error_log('Member profile status sync failed: ' . $e->getMessage());
        }
    }

    if (!$member) {
        http_response_code(404);
        echo json_encode(['success' => false, 'message' => 'Member not found']);
        exit;
    }

    switch ($action) {
        case 'profile':
            echo json_encode([
                'success' => true,
                'data' => $member,
                'gender' => $gender
            ]);
            break;

        case 'attendance':
            $year = $_GET['year'] ?? date('Y');
            $month = $_GET['month'] ?? date('m');

            $attendance = new Attendance($db, $gender);
            $calendarData = $attendance->getCalendarData($member['id'], $year, $month);
            $attendanceList = $attendance->getByMemberId($member['id']);

            echo json_encode([
                'success' => true,
                'calendar' => $calendarData,
                'list' => $attendanceList
            ]);
            break;

        case 'payments':
            $payment = new Payment($db, $gender);
            $payments = $payment->getByMemberId($member['id']);

            echo json_encode([
                'success' => true,
                'data' => $payments
            ]);
            break;

        default:
            $attendance = new Attendance($db, $gender);
            $payment = new Payment($db, $gender);

            $year = date('Y');
            $month = date('m');
            $calendarData = $attendance->getCalendarData($member['id'], $year, $month);
            $payments = $payment->getByMemberId($member['id']);

            $todayStr = date('Y-m-d');
            $dueAmount = (float)($member['total_due_amount'] ?? 0);
            $nextDueDate = $member['next_fee_due_date'] ?? null;
            $effectiveStatus = $member['calculated_status'] ?? $member['status'] ?? 'inactive';

            $isDefaulter = false;
            if ($effectiveStatus === 'active') {
                if ($dueAmount > 0 && (!empty($nextDueDate) && $nextDueDate < $todayStr)) {
                    $isDefaulter = true;
                } elseif ($dueAmount > 0 && empty($nextDueDate)) {
                    $defaulterStmt = $db->prepare("SELECT MAX(payment_date) AS last_payment_date FROM payments_{$gender} WHERE member_id = :member_id");
                    $defaulterStmt->bindValue(':member_id', $member['id'], PDO::PARAM_INT);
                    $defaulterStmt->execute();
                    $lastPayment = $defaulterStmt->fetch();
                    $memberTable = 'members_' . $gender;
                    $joinDateColumn = resolve_member_date_column($db, $memberTable);
                    $lastPaymentDate = $lastPayment['last_payment_date'] ?? ($member[$joinDateColumn] ?? $todayStr);
                    $daysSincePayment = (strtotime($todayStr) - strtotime($lastPaymentDate)) / (60 * 60 * 24);
                    $isDefaulter = ($daysSincePayment >= 30);
                }
            }

            echo json_encode([
                'success' => true,
                'profile' => $member,
                'gender' => $gender,
                'viewer_role' => $sessionRole,
                'is_defaulter' => $isDefaulter,
                'default_date' => $nextDueDate,
                'payments' => $payments,
                'attendance' => [
                    'calendar' => $calendarData,
                    'year' => $year,
                    'month' => $month
                ]
            ]);
    }
} catch (Exception $e) {
    http_response_code(500);
    echo json_encode([
        'success' => false,
        'message' => 'Server error: ' . $e->getMessage()
    ]);
}
