<?php
/**
 * Members API (Gender-Aware)
 */

require_once __DIR__ . '/../config/config.php';
require_once __DIR__ . '/../config/database.php';
require_once __DIR__ . '/../app/models/Member.php';
require_once __DIR__ . '/../app/helpers/AdminLogger.php';
require_once __DIR__ . '/../app/helpers/AuthHelper.php';

header('Content-Type: application/json');

AuthHelper::requireAdminOrStaff();

function memberCodeExistsAcrossGenders(PDO $db, string $memberCode, ?string $excludeGender = null, ?int $excludeId = null): bool {
    $memberCode = trim($memberCode);
    foreach (['men', 'women'] as $gender) {
        $sql = "SELECT id FROM members_{$gender} WHERE member_code = :member_code";
        if ($excludeGender === $gender && $excludeId !== null) {
            $sql .= ' AND id != :id';
        }
        $sql .= ' LIMIT 1';

        $stmt = $db->prepare($sql);
        $stmt->bindValue(':member_code', $memberCode, PDO::PARAM_STR);
        if ($excludeGender === $gender && $excludeId !== null) {
            $stmt->bindValue(':id', $excludeId, PDO::PARAM_INT);
        }
        $stmt->execute();
        if ($stmt->fetch(PDO::FETCH_ASSOC)) {
            return true;
        }
    }

    return false;
}

function normalizeMemberComparableValue($value): ?string {
    if ($value === null) {
        return null;
    }

    $value = trim((string)$value);
    return $value === '' ? null : $value;
}

function normalizeMemberMoneyValue($value): string {
    return number_format((float)$value, 2, '.', '');
}

function memberPayloadComparableArray(array $data, bool $includeStatus = true): array {
    $payload = [
        'member_code' => trim((string)($data['member_code'] ?? '')),
        'name' => trim((string)($data['name'] ?? '')),
        'email' => normalizeMemberComparableValue($data['email'] ?? null),
        'phone' => trim((string)($data['phone'] ?? '')),
        'rfid_uid' => normalizeMemberComparableValue($data['rfid_uid'] ?? null),
        'address' => normalizeMemberComparableValue($data['address'] ?? null),
        'profile_image' => normalizeMemberComparableValue($data['profile_image'] ?? null),
        'membership_type' => trim((string)($data['membership_type'] ?? 'Basic')),
        'join_date' => trim((string)($data['join_date'] ?? '')),
        'admission_fee' => normalizeMemberMoneyValue($data['admission_fee'] ?? 0),
        'monthly_fee' => normalizeMemberMoneyValue($data['monthly_fee'] ?? 0),
        'ptf_fee' => normalizeMemberMoneyValue($data['ptf_fee'] ?? 0),
        'locker_fee' => normalizeMemberMoneyValue($data['locker_fee'] ?? 0),
        'next_fee_due_date' => normalizeMemberComparableValue($data['next_fee_due_date'] ?? null),
        'total_due_amount' => normalizeMemberMoneyValue($data['total_due_amount'] ?? 0)
    ];

    if ($includeStatus) {
        $payload['status'] = in_array($data['status'] ?? 'active', ['active', 'inactive'], true) ? $data['status'] : 'active';
    }

    return $payload;
}

function memberRecordComparableArray(array $record, bool $includeStatus = true): array {
    $payload = [
        'member_code' => trim((string)($record['member_code'] ?? '')),
        'name' => trim((string)($record['name'] ?? '')),
        'email' => normalizeMemberComparableValue($record['email'] ?? null),
        'phone' => trim((string)($record['phone'] ?? '')),
        'rfid_uid' => normalizeMemberComparableValue($record['rfid_uid'] ?? null),
        'address' => normalizeMemberComparableValue($record['address'] ?? null),
        'profile_image' => normalizeMemberComparableValue($record['profile_image'] ?? null),
        'membership_type' => trim((string)($record['membership_type'] ?? 'Basic')),
        'join_date' => trim((string)($record['join_date'] ?? '')),
        'admission_fee' => normalizeMemberMoneyValue($record['admission_fee'] ?? 0),
        'monthly_fee' => normalizeMemberMoneyValue($record['monthly_fee'] ?? 0),
        'ptf_fee' => normalizeMemberMoneyValue($record['ptf_fee'] ?? 0),
        'locker_fee' => normalizeMemberMoneyValue($record['locker_fee'] ?? 0),
        'next_fee_due_date' => normalizeMemberComparableValue($record['next_fee_due_date'] ?? null),
        'total_due_amount' => normalizeMemberMoneyValue($record['total_due_amount'] ?? 0)
    ];

    if ($includeStatus) {
        $payload['status'] = in_array($record['status'] ?? 'active', ['active', 'inactive'], true) ? $record['status'] : 'active';
    }

    return $payload;
}

function memberPayloadMatchesRecord(array $record, array $data, bool $includeStatus = true): bool {
    return memberRecordComparableArray($record, $includeStatus) === memberPayloadComparableArray($data, $includeStatus);
}

function tableHasUniquePhoneIndex(PDO $db, string $tableName): bool {
    try {
        $stmt = $db->query("SHOW INDEX FROM `{$tableName}` WHERE Column_name = 'phone' AND Non_unique = 0");
        return (bool)$stmt->fetch(PDO::FETCH_ASSOC);
    } catch (Throwable $e) {
        return true;
    }
}

$method = $_SERVER['REQUEST_METHOD'];
$action = $_GET['action'] ?? '';
$gender = $_GET['gender'] ?? 'men';
$gender = in_array($gender, ['men', 'women'], true) ? $gender : 'men';

try {
    $database = new Database();
    $db = $database->getConnection();
    // Self-heal optional application columns (ptf_fee/cnic/dob/emergency_*) on the
    // member tables before an admin write, so Add/Edit can persist Trainer Fee even
    // on installs where no registration was ever approved.
    if ($action === 'create' || $action === 'update') {
        require_once __DIR__ . '/../app/models/MemberRegistration.php';
        try { (new MemberRegistration($db))->ensureMemberExtraColumns($gender); } catch (Throwable $e) { error_log('members.php ensure extra cols: ' . $e->getMessage()); }
    }
    $member = new Member($db, $gender);
    $adminLogger = new AdminLogger($db);

    switch ($action) {
        case 'list':
            $page = $_GET['page'] ?? 1;
            $limit = $_GET['limit'] ?? 20;
            $search = $_GET['search'] ?? '';
            $status = $_GET['status'] ?? null;  // 'active' or 'inactive' or null for all
            $filters = [
                'due_status' => $_GET['due_status'] ?? null,
                'due_within_days' => $_GET['due_within_days'] ?? null,
                'checked_in' => $_GET['checked_in'] ?? null,
                'sort_by' => $_GET['sort_by'] ?? null,
                'sort_dir' => $_GET['sort_dir'] ?? null,
            ];

            // Throttle status sync to at most once every 5 minutes per gender
            $syncJobName = 'status_sync_' . $gender;
            $syncCheckStmt = $db->prepare("SELECT last_run FROM system_jobs WHERE job_name = :name LIMIT 1");
            $syncCheckStmt->bindValue(':name', $syncJobName, PDO::PARAM_STR);
            $syncCheckStmt->execute();
            $syncJob = $syncCheckStmt->fetch(PDO::FETCH_ASSOC);
            $shouldSync = !$syncJob || !$syncJob['last_run'] || (time() - strtotime($syncJob['last_run'])) > 300;
            if ($shouldSync) {
                try {
                    $member->syncAllActivityStatuses();
                    $db->prepare("INSERT INTO system_jobs (job_name, last_run, status) VALUES (:name, NOW(), 'completed')
                              ON DUPLICATE KEY UPDATE last_run = NOW(), status = 'completed'")->execute([':name' => $syncJobName]);
                } catch (Throwable $syncError) {
                    error_log('Members API status sync skipped: ' . $syncError->getMessage());
                }
            }
            $result = $member->getAll($page, $limit, $search, $status, $filters);
            echo json_encode([
                'success' => true,
                'data' => $result['data'],
                'pagination' => [
                    'total' => $result['total'],
                    'page' => $result['page'],
                    'limit' => $result['limit'],
                    'pages' => ceil($result['total'] / $result['limit'])
                ]
            ]);
            break;

        case 'get':
            $id = $_GET['id'] ?? null;
            if ($id) {
                $member->syncActivityStatus($id);
                $data = $member->getById($id);
                if ($data) {
                    echo json_encode(['success' => true, 'data' => $data]);
                } else {
                    http_response_code(404);
                    echo json_encode(['success' => false, 'message' => 'Member not found']);
                }
            } else {
                http_response_code(400);
                echo json_encode(['success' => false, 'message' => 'Missing member ID']);
            }
            break;

        case 'getByCode':
            $code = $_GET['code'] ?? null;
            if ($code) {
                $data = $member->getByCode($code);
                if ($data && isset($data['id'])) {
                    $member->syncActivityStatus((int)$data['id']);
                    $data = $member->getById((int)$data['id']);
                }
                if ($data) {
                    echo json_encode(['success' => true, 'data' => $data]);
                } else {
                    http_response_code(404);
                    echo json_encode(['success' => false, 'message' => 'Member not found']);
                }
            } else {
                http_response_code(400);
                echo json_encode(['success' => false, 'message' => 'Missing member code']);
            }
            break;

        case 'getByRfid':
            $rfidUid = $_GET['rfid_uid'] ?? null;
            if ($rfidUid) {
                $data = $member->getByRfidUid($rfidUid);
                if ($data && isset($data['id'])) {
                    $member->syncActivityStatus((int)$data['id']);
                    $data = $member->getById((int)$data['id']);
                }
                if ($data) {
                    echo json_encode(['success' => true, 'data' => $data]);
                } else {
                    http_response_code(404);
                    echo json_encode(['success' => false, 'message' => 'Member not found']);
                }
            } else {
                http_response_code(400);
                echo json_encode(['success' => false, 'message' => 'Missing RFID UID']);
            }
            break;

        case 'next_code':
            require_once __DIR__ . '/../app/models/MemberRegistration.php';
            $regModel = new MemberRegistration($db);
            echo json_encode([
                'success' => true,
                'gender' => $gender,
                'next_code' => $regModel->suggestNextMemberCode($gender),
            ]);
            break;

        case 'create':
            AuthHelper::ensureAdminAction('Only admin can create members');
            if ($method === 'POST') {
                $data = json_decode(file_get_contents('php://input'), true);
                if (!is_array($data)) {
                    http_response_code(400);
                    echo json_encode(['success' => false, 'message' => 'Invalid request payload']);
                    exit;
                }

                // Validate required fields
                $required = ['member_code', 'name', 'phone', 'join_date'];
                foreach ($required as $field) {
                    if (empty($data[$field])) {
                        http_response_code(400);
                        echo json_encode(['success' => false, 'message' => "Missing required field: $field"]);
                        exit;
                    }
                }

                // Enforce gender code prefix: M... for men, F... for women
                $data['member_code'] = Member::normalizeCodeForGender((string)$data['member_code'], $gender);

                // Validate phone number format
                $phone = preg_replace('/\D/', '', $data['phone']);
                if (strlen($phone) < 10 || strlen($phone) > 11) {
                    http_response_code(400);
                    echo json_encode(['success' => false, 'message' => 'Invalid phone number format']);
                    exit;
                }

                $existingMember = $member->getByCode((string)$data['member_code']);
                if ($existingMember && memberPayloadMatchesRecord($existingMember, $data, false)) {
                    $member->syncActivityStatus((int)$existingMember['id']);
                    $freshData = $member->getById((int)$existingMember['id']);
                    echo json_encode(['success' => true, 'id' => (int)$existingMember['id'], 'message' => 'Member already saved', 'member_status' => $freshData['calculated_status'] ?? $freshData['status'] ?? ($existingMember['status'] ?? 'active'), 'replayed' => true]);
                    break;
                }

                if (memberCodeExistsAcrossGenders($db, (string)$data['member_code'])) {
                    http_response_code(409);
                    echo json_encode(['success' => false, 'message' => 'Member code already exists']);
                    exit;
                }

                if (tableHasUniquePhoneIndex($db, "members_{$gender}")) {
                    $phoneCheck = $db->prepare("SELECT id FROM members_{$gender} WHERE phone = :phone LIMIT 1");
                    $phoneCheck->bindValue(':phone', trim($data['phone']), PDO::PARAM_STR);
                    $phoneCheck->execute();
                    if ($phoneCheck->fetch()) {
                        http_response_code(409);
                        echo json_encode(['success' => false, 'message' => 'Phone number already exists']);
                        exit;
                    }
                }

                // Validate RFID UID if provided
                if (!empty($data['rfid_uid'])) {
                    $rfidUid = trim($data['rfid_uid']);
                    // Check if RFID UID is already assigned
                    $query = "SELECT id FROM members_{$gender} WHERE rfid_uid = :rfid_uid AND rfid_uid IS NOT NULL LIMIT 1";
                    $stmt = $db->prepare($query);
                    $stmt->bindValue(':rfid_uid', $rfidUid, PDO::PARAM_STR);
                    $stmt->execute();
                    if ($stmt->rowCount() > 0) {
                        http_response_code(409);
                        echo json_encode(['success' => false, 'message' => 'RFID UID already assigned to another member']);
                        exit;
                    }
                }

                $memberData = [
                    'member_code' => trim($data['member_code']),
                    'name' => trim($data['name']),
                    'email' => $data['email'] ?? null,
                    'phone' => trim((string)$data['phone']),
                    'rfid_uid' => !empty($data['rfid_uid']) ? trim($data['rfid_uid']) : null,
                    'address' => $data['address'] ?? null,
                    'profile_image' => $data['profile_image'] ?? null,
                    'membership_type' => $data['membership_type'] ?? 'Basic',
                    'join_date' => $data['join_date'],
                    'admission_fee' => (float)($data['admission_fee'] ?? 0.00),
                    'monthly_fee' => (float)($data['monthly_fee'] ?? 0.00),
                    'ptf_fee' => (float)($data['ptf_fee'] ?? 0.00),
                    'locker_fee' => (float)($data['locker_fee'] ?? 0.00),
                    'next_fee_due_date' => $data['next_fee_due_date'] ?? null,
                    'total_due_amount' => max(0, (float)($data['total_due_amount'] ?? 0.00)),
                    'status' => $data['status'] ?? 'active',
                    'is_checked_in' => 0
                ];

                $id = $member->create($memberData);
                if ($id) {
                    $member->syncActivityStatus((int)$id);
                    $freshData = $member->getById((int)$id);
                    $adminLogger->log('member_created', 'member_' . $gender, $id, null, [
                        'member_code' => $memberData['member_code'],
                        'name' => $memberData['name'],
                        'phone' => $memberData['phone'],
                        'member_status' => $freshData['calculated_status'] ?? $freshData['status'] ?? $memberData['status']
                    ]);
                    echo json_encode(['success' => true, 'id' => $id, 'message' => 'Member created successfully', 'member_status' => $freshData['calculated_status'] ?? $freshData['status'] ?? $memberData['status']]);
                } else {
                    http_response_code(500);
                    echo json_encode(['success' => false, 'message' => 'Failed to create member']);
                }
            }
            break;

        case 'update':
            AuthHelper::ensureAdminAction('Only admin can update members');
            if ($method === 'POST' || $method === 'PUT') {
                $data = json_decode(file_get_contents('php://input'), true);
                if (!is_array($data)) {
                    http_response_code(400);
                    echo json_encode(['success' => false, 'message' => 'Invalid request payload']);
                    exit;
                }

                $id = $data['id'] ?? $_GET['id'] ?? null;

                if (!$id) {
                    http_response_code(400);
                    echo json_encode(['success' => false, 'message' => 'Missing member ID']);
                    exit;
                }

                $required = ['member_code', 'name', 'join_date'];
                foreach ($required as $field) {
                    if (empty($data[$field])) {
                        http_response_code(400);
                        echo json_encode(['success' => false, 'message' => "Missing required field: $field"]);
                        exit;
                    }
                }

                $trimmedPhone = trim((string)($data['phone'] ?? ''));
                if ($trimmedPhone !== '') {
                    $digitsOnly = preg_replace('/\D/', '', $trimmedPhone);
                    if (strlen($digitsOnly) < 10 || strlen($digitsOnly) > 11) {
                        http_response_code(400);
                        echo json_encode(['success' => false, 'message' => 'Invalid phone number format']);
                        exit;
                    }
                }

                $currentMember = $member->getById((int)$id);
                if (!$currentMember) {
                    http_response_code(404);
                    echo json_encode(['success' => false, 'message' => 'Member not found']);
                    exit;
                }

                if (strcasecmp(trim((string)$data['member_code']), trim((string)($currentMember['member_code'] ?? ''))) !== 0) {
                    $data['member_code'] = Member::normalizeCodeForGender((string)$data['member_code'], $gender);
                }

                $expectedUpdatedAt = trim((string)($data['expected_updated_at'] ?? ''));
                if ($expectedUpdatedAt !== '' && isset($currentMember['updated_at']) && (string)$currentMember['updated_at'] !== $expectedUpdatedAt) {
                    if (memberPayloadMatchesRecord($currentMember, $data)) {
                        $member->syncActivityStatus((int)$id);
                        $freshData = $member->getById((int)$id);
                        echo json_encode(['success' => true, 'message' => 'Member already up to date', 'member_status' => $freshData['calculated_status'] ?? $freshData['status'] ?? ($currentMember['status'] ?? 'active'), 'replayed' => true]);
                        break;
                    }

                    http_response_code(409);
                    echo json_encode(['success' => false, 'message' => 'Member changed while you were offline. Reopen and merge before retrying.']);
                    exit;
                }

                if (memberCodeExistsAcrossGenders($db, (string)$data['member_code'], $gender, (int)$id)) {
                    http_response_code(409);
                    echo json_encode(['success' => false, 'message' => 'Member code already exists']);
                    exit;
                }

                if ($trimmedPhone !== '' && tableHasUniquePhoneIndex($db, "members_{$gender}")) {
                    $phoneCheck = $db->prepare("SELECT id FROM members_{$gender} WHERE phone = :phone AND id != :id LIMIT 1");
                    $phoneCheck->bindValue(':phone', $trimmedPhone, PDO::PARAM_STR);
                    $phoneCheck->bindValue(':id', (int)$id, PDO::PARAM_INT);
                    $phoneCheck->execute();
                    if ($phoneCheck->fetch()) {
                        http_response_code(409);
                        echo json_encode(['success' => false, 'message' => 'Phone number already exists']);
                        exit;
                    }
                }

                if (!empty($data['rfid_uid'])) {
                    $rfidCheck = $db->prepare("SELECT id FROM members_{$gender} WHERE rfid_uid = :rfid_uid AND id != :id LIMIT 1");
                    $rfidCheck->bindValue(':rfid_uid', trim($data['rfid_uid']), PDO::PARAM_STR);
                    $rfidCheck->bindValue(':id', (int)$id, PDO::PARAM_INT);
                    $rfidCheck->execute();
                    if ($rfidCheck->fetch()) {
                        http_response_code(409);
                        echo json_encode(['success' => false, 'message' => 'RFID UID already assigned to another member']);
                        exit;
                    }
                }

                $memberData = [
                    'member_code' => trim($data['member_code']),
                    'name' => trim($data['name']),
                    'email' => $data['email'] ?? null,
                    'phone' => $trimmedPhone !== '' ? $trimmedPhone : null,
                    'rfid_uid' => !empty($data['rfid_uid']) ? trim($data['rfid_uid']) : null,
                    'address' => $data['address'] ?? null,
                    'profile_image' => $data['profile_image'] ?? null,
                    'membership_type' => $data['membership_type'] ?? 'Basic',
                    'join_date' => $data['join_date'],
                    'admission_fee' => (float)($data['admission_fee'] ?? 0.00),
                    'monthly_fee' => (float)($data['monthly_fee'] ?? 0.00),
                    'ptf_fee' => (float)($data['ptf_fee'] ?? 0.00),
                    'locker_fee' => (float)($data['locker_fee'] ?? 0.00),
                    'next_fee_due_date' => $data['next_fee_due_date'] ?? null,
                    'total_due_amount' => max(0, (float)($data['total_due_amount'] ?? 0.00)),
                    'status' => $data['status'] ?? 'active'
                ];

                $updateResult = $member->update($id, $memberData);
                if ($updateResult === false) {
                    http_response_code(500);
                    echo json_encode(['success' => false, 'message' => 'Failed to update member']);
                    exit;
                }

                if ($updateResult === 0 && $expectedUpdatedAt !== '') {
                    $postUpdateMember = $member->getById((int)$id);
                    if (!$postUpdateMember || !memberPayloadMatchesRecord($postUpdateMember, $data)) {
                        http_response_code(409);
                        echo json_encode(['success' => false, 'message' => 'Member changed while you were offline. Reopen and merge before retrying.']);
                        exit;
                    }
                }

                $member->syncActivityStatus((int)$id);
                $freshData = $member->getById((int)$id);
                $adminLogger->log('member_updated', 'member_' . $gender, $id, null, [
                    'member_code' => $memberData['member_code'],
                    'name' => $memberData['name'],
                    'phone' => $memberData['phone'],
                    'status' => $freshData['calculated_status'] ?? $freshData['status'] ?? $memberData['status']
                ]);
                echo json_encode(['success' => true, 'message' => 'Member updated successfully', 'member_status' => $freshData['calculated_status'] ?? $freshData['status'] ?? $memberData['status']]);
            }
            break;

        case 'delete':
            AuthHelper::ensureAdminAction('Only admin can delete members');
            if ($method === 'DELETE' || $method === 'POST') {
                $id = $_GET['id'] ?? json_decode(file_get_contents('php://input'), true)['id'] ?? null;

                if (!$id) {
                    http_response_code(400);
                    echo json_encode(['success' => false, 'message' => 'Missing member ID']);
                    exit;
                }

                if ($member->delete($id)) {
                    $adminLogger->log('member_deleted', 'member_' . $gender, $id);
                    echo json_encode(['success' => true, 'message' => 'Member deleted successfully']);
                } else {
                    http_response_code(500);
                    echo json_encode(['success' => false, 'message' => 'Failed to delete member']);
                }
            }
            break;

        case 'updateFeeDueDate':
            if ($method === 'POST') {
                $data = json_decode(file_get_contents('php://input'), true);
                $id = $data['id'] ?? null;
                $date = $data['date'] ?? null;

                if (!$id || !$date) {
                    http_response_code(400);
                    echo json_encode(['success' => false, 'message' => 'Missing member ID or date']);
                    exit;
                }

                if ($member->updateFeeDueDate($id, $date)) {
                    $adminLogger->log('member_due_date_updated', 'member_' . $gender, $id, null, [
                        'next_fee_due_date' => $date
                    ]);
                    echo json_encode(['success' => true, 'message' => 'Fee due date updated successfully']);
                } else {
                    http_response_code(500);
                    echo json_encode(['success' => false, 'message' => 'Failed to update fee due date']);
                }
            }
            break;

        case 'stats':
            $stats = $member->getStats();
            echo json_encode(['success' => true, 'data' => $stats]);
            break;

        case 'recent':
            $limit = $_GET['limit'] ?? 10;
            $data = $member->getRecent($limit);
            echo json_encode(['success' => true, 'data' => $data]);
            break;

        case 'search_all':
            // Search across both genders — returns merged results with a 'gender' field
            $q = trim($_GET['q'] ?? '');
            if (strlen($q) < 2) {
                echo json_encode(['success' => true, 'data' => []]);
                break;
            }
            $param = '%' . $q . '%';
            $results = [];
            foreach (['men', 'women'] as $g) {
                $tbl = 'members_' . $g;
                $dc = resolve_member_date_column($db, $tbl);
                $statusExpr = Member::getStatusCaseExpression(
                    $dc,
                    'attendance_' . $g,
                    'id',
                    'status',
                    table_has_column($db, $tbl, 'status_force_active') ? 'status_force_active' : '0'
                );
                $stmt = $db->prepare("SELECT id, member_code, name, phone, status, {$statusExpr} AS calculated_status, total_due_amount, '{$g}' AS gender, {$dc} AS join_date
                                      FROM {$tbl}
                                      WHERE member_code LIKE :q1 OR name LIKE :q2 OR phone LIKE :q3
                                      ORDER BY name ASC LIMIT 30");
                $stmt->bindValue(':q1', $param, PDO::PARAM_STR);
                $stmt->bindValue(':q2', $param, PDO::PARAM_STR);
                $stmt->bindValue(':q3', $param, PDO::PARAM_STR);
                $stmt->execute();
                $results = array_merge($results, $stmt->fetchAll(PDO::FETCH_ASSOC));
            }
            // Sort merged results by name
            usort($results, fn($a, $b) => strcmp($a['name'], $b['name']));
            echo json_encode(['success' => true, 'data' => array_slice($results, 0, 50)]);
            break;

        default:
            http_response_code(404);
            echo json_encode(['success' => false, 'message' => 'Invalid action']);
    }
} catch (Throwable $e) {
    error_log('Members API error: ' . $e->getMessage());
    $statusCode = $e instanceof InvalidArgumentException ? 400 : 500;
    http_response_code($statusCode);
    echo json_encode([
        'success' => false,
        'message' => $statusCode === 400 ? $e->getMessage() : 'An unexpected server error occurred.'
    ]);
}

