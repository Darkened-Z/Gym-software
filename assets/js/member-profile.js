/**
 * Member Profile JavaScript
 * Enforces role-scoped access (members see strictly their own profile;
 * admin/staff get front-desk lookup) and renders the Bento portal layout.
 */

let currentViewerAuth = null;
let currentMemberData = null;
let allMemberPayments = [];
let currentPaymentPage = 1;
const PAYMENTS_PER_PAGE = 10;

function escapeProfileHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[ch]));
}

function isMemberViewer() {
    return currentViewerAuth && currentViewerAuth.role === 'member';
}

document.addEventListener('DOMContentLoaded', async function () {
    const lookupControls = document.getElementById('mpLookupControls');
    const lookupBtn = document.getElementById('lookupBtn');
    const lookupInput = document.getElementById('memberCodeInput');
    const roleBadge = document.getElementById('mpPortalRoleBadge');
    const contentDiv = document.getElementById('memberContent');

    const bindStaffLookupControls = () => {
        if (lookupControls) lookupControls.style.display = 'flex';
        if (roleBadge) roleBadge.textContent = 'Front Desk';
        if (lookupBtn) {
            lookupBtn.addEventListener('click', handleLookup);
        }
        if (lookupInput) {
            lookupInput.setAttribute('autocomplete', 'off');
            lookupInput.setAttribute('spellcheck', 'false');
            lookupInput.setAttribute('autocapitalize', 'characters');
            lookupInput.setAttribute('enterkeyhint', 'go');
            lookupInput.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    handleLookup();
                }
            });
        }
    };

    window.addEventListener('attendance-outbox:flush-end', event => {
        const detail = event?.detail || {};
        if ((detail.replayed || 0) <= 0 && (detail.dropped || 0) <= 0) {
            return;
        }
        if (currentMemberData && currentMemberData.code) {
            loadMemberProfile(currentMemberData.code);
        }
    });

    if (Utils.isOnline()) {
        try {
            const authRes = await fetch('api/auth.php?action=check', { cache: 'no-store' });
            const auth = await authRes.json();
            if (!auth || !auth.authenticated) {
                window.location.replace('index.html');
                return;
            }
            currentViewerAuth = auth;

            if (auth.role === 'member') {
                // Members can NEVER search or switch to other member profiles.
                if (lookupControls) lookupControls.remove();
                if (roleBadge) roleBadge.textContent = 'Member Portal';

                if (auth.gender && window.MEMBER_GENDER && auth.gender !== window.MEMBER_GENDER) {
                    window.location.replace(`member-profile-${auth.gender}.html`);
                    return;
                }

                // Scrub mismatched ?code= query param if someone edited the URL.
                try {
                    const url = new URL(window.location.href);
                    const qCode = url.searchParams.get('code');
                    if (qCode && qCode.trim().toLowerCase() !== String(auth.member_code || '').trim().toLowerCase()) {
                        url.searchParams.delete('code');
                        window.history.replaceState({}, '', url.toString());
                    }
                } catch (_) {}

                pruneMemberSnapshotsExcept(auth.member_code);
                loadMemberProfile(auth.member_code);
                return;
            }

            if (auth.role === 'admin' || auth.role === 'staff') {
                bindStaffLookupControls();
                const params = new URLSearchParams(window.location.search);
                const codeFromUrl = (params.get('code') || '').trim();
                if (codeFromUrl) {
                    if (lookupInput) lookupInput.value = codeFromUrl;
                    loadMemberProfile(codeFromUrl);
                } else if (contentDiv) {
                    contentDiv.innerHTML = `
                        <div class="mp-empty-prompt">
                            <i class="fa-solid fa-id-card"></i>
                            <strong style="color: var(--text-primary); font-size: 1.05rem;">Front-Desk Member Lookup</strong>
                            <span>Enter a member code in the bar above to open their profile, payment receipts, and attendance.</span>
                        </div>
                    `;
                    focusLookupInput();
                }
                return;
            }

            window.location.replace('index.html');
            return;
        } catch (err) {
            console.warn('Auth check failed, trying offline fallback:', err);
        }
    }

    // Offline fallback using last verified session state
    const lastRole = sessionStorage.getItem('gym_last_role');
    const lastCode = sessionStorage.getItem('gym_last_member_code');
    const lastGender = sessionStorage.getItem('gym_last_gender') || window.MEMBER_GENDER || 'men';

    if (lastRole === 'member' && lastCode) {
        if (lookupControls) lookupControls.remove();
        if (roleBadge) roleBadge.textContent = 'Member Portal';
        currentViewerAuth = { authenticated: true, role: 'member', member_code: lastCode, gender: lastGender };
        loadMemberProfile(lastCode);
    } else if (lastRole === 'admin' || lastRole === 'staff') {
        currentViewerAuth = { authenticated: true, role: lastRole };
        bindStaffLookupControls();
        const params = new URLSearchParams(window.location.search);
        const codeFromUrl = (params.get('code') || '').trim();
        if (codeFromUrl) {
            if (lookupInput) lookupInput.value = codeFromUrl;
            loadMemberProfile(codeFromUrl);
        }
    } else {
        window.location.replace('index.html');
    }
});

const MEMBER_PROFILE_SNAPSHOT_STORAGE_KEY = 'gym-member-profile-snapshots-v1';
const MEMBER_PROFILE_SNAPSHOT_LIMIT = 10;
const MEMBER_PROFILE_SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MEMBER_PROFILE_SNAPSHOT_STALE_MS = 24 * 60 * 60 * 1000;
const MEMBER_PROFILE_SNAPSHOT_MODULE = 'member-profile';
const MEMBER_PROFILE_PUBLIC_FIELDS = [
    'id',
    'member_code',
    'name',
    'membership_type',
    'monthly_fee',
    'ptf_fee',
    'join_date',
    'status',
    'calculated_status',
    'next_fee_due_date',
    'total_due_amount',
    'updated_at',
    'is_checked_in'
];

function getOfflineStateApi() {
    return window.OfflineState && typeof window.OfflineState.getCapabilityStatus === 'function' ? window.OfflineState : null;
}

function getRenewalStatus() {
    const offlineState = getOfflineStateApi();
    return offlineState ? offlineState.getRenewalStatus() : null;
}

function getLookupInput() {
    return document.getElementById('memberCodeInput');
}

function focusLookupInput(options = {}) {
    if (isMemberViewer()) return;
    const input = getLookupInput();
    if (!input) return;

    const clear = Boolean(options.clear);
    const select = Boolean(options.select);

    requestAnimationFrame(() => {
        if (clear) input.value = '';
        input.focus();
        if (select && input.value) input.select();
    });
}

function parseMemberProfileSnapshotStore() {
    const offlineState = getOfflineStateApi();
    if (offlineState && typeof offlineState.listSnapshots === 'function') {
        return offlineState.listSnapshots(MEMBER_PROFILE_SNAPSHOT_MODULE).map(entry => entry.payload || entry.snapshot || entry).filter(Boolean);
    }

    try {
        const raw = window.localStorage.getItem(MEMBER_PROFILE_SNAPSHOT_STORAGE_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
        return [];
    }
}

function writeMemberProfileSnapshotStore(entries) {
    const offlineState = getOfflineStateApi();
    if (offlineState && typeof offlineState.clearSnapshots === 'function' && typeof offlineState.storeSnapshot === 'function') {
        offlineState.clearSnapshots(MEMBER_PROFILE_SNAPSHOT_MODULE);
        entries.forEach(entry => {
            const normalized = normalizeMemberProfileSnapshot(entry);
            if (!normalized) return;
            const snapshotKey = `${normalized.gender}:${normalized.member_code.toLowerCase()}`;
            offlineState.storeSnapshot(MEMBER_PROFILE_SNAPSHOT_MODULE, snapshotKey, normalized, {
                ttlMs: MEMBER_PROFILE_SNAPSHOT_TTL_MS,
                limit: MEMBER_PROFILE_SNAPSHOT_LIMIT,
                source: normalized.source || 'live'
            });
        });
        try { window.localStorage.removeItem(MEMBER_PROFILE_SNAPSHOT_STORAGE_KEY); } catch (_) {}
        return;
    }

    try {
        window.localStorage.setItem(MEMBER_PROFILE_SNAPSHOT_STORAGE_KEY, JSON.stringify(entries));
    } catch (error) {
        console.warn('Unable to persist member profile snapshot cache:', error);
    }
}

function clearMemberProfileSnapshotStore() {
    const offlineState = getOfflineStateApi();
    if (offlineState && typeof offlineState.clearSnapshots === 'function') {
        offlineState.clearSnapshots(MEMBER_PROFILE_SNAPSHOT_MODULE);
        try { window.localStorage.removeItem(MEMBER_PROFILE_SNAPSHOT_STORAGE_KEY); } catch (_) {}
        return;
    }

    try {
        window.localStorage.removeItem(MEMBER_PROFILE_SNAPSHOT_STORAGE_KEY);
    } catch (error) {
        console.warn('Unable to clear member profile snapshot cache:', error);
    }
}

function pruneMemberSnapshotsExcept(allowedCode) {
    const target = String(allowedCode || '').trim().toLowerCase();
    if (!target) {
        clearMemberProfileSnapshotStore();
        return;
    }
    const existing = parseMemberProfileSnapshotStore();
    const filtered = existing.filter(e => {
        const code = String(e?.member_code || e?.profile?.member_code || '').trim().toLowerCase();
        return code === target;
    });
    if (filtered.length !== existing.length) {
        writeMemberProfileSnapshotStore(filtered);
    }
}

function normalizeMemberProfileSnapshot(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const profile = entry.profile && typeof entry.profile === 'object' ? entry.profile : null;
    const memberCode = String(entry.member_code || profile?.member_code || '').trim();
    const gender = entry.gender === 'women' ? 'women' : 'men';
    const cachedAt = typeof entry.cached_at === 'string' && entry.cached_at ? entry.cached_at : new Date().toISOString();
    const renewalStatus = entry.renewal_status && typeof entry.renewal_status === 'object' ? {
        status: entry.renewal_status.status || 'unknown',
        online: Boolean(entry.renewal_status.online),
        windowDays: Number(entry.renewal_status.windowDays || 7),
        warningLeadHours: Number(entry.renewal_status.warningLeadHours || 24),
        expiresAt: entry.renewal_status.expiresAt || null,
        label: entry.renewal_status.label || 'Offline renewal status',
        message: entry.renewal_status.message || null,
        canUseFullOffline: Boolean(entry.renewal_status.canUseFullOffline)
    } : null;

    if (!memberCode || !profile || !profile.id) return null;

    return {
        member_code: memberCode,
        gender,
        cached_at: cachedAt,
        last_used_at: typeof entry.last_used_at === 'string' && entry.last_used_at ? entry.last_used_at : cachedAt,
        source: typeof entry.source === 'string' && entry.source ? entry.source : 'live',
        profile: redactMemberProfileForOffline(profile),
        is_defaulter: Boolean(entry.is_defaulter),
        default_date: entry.default_date || profile.next_fee_due_date || null,
        read_only: true,
        renewal_status: renewalStatus
    };
}

function pruneMemberProfileSnapshots(entries) {
    const cutoff = Date.now() - MEMBER_PROFILE_SNAPSHOT_TTL_MS;
    const seen = new Set();
    const pruned = [];

    entries.forEach(entry => {
        const normalized = normalizeMemberProfileSnapshot(entry);
        if (!normalized) return;
        const cachedAt = new Date(normalized.cached_at).getTime();
        if (!Number.isFinite(cachedAt) || cachedAt < cutoff) return;
        const key = `${normalized.gender}:${normalized.member_code.toLowerCase()}`;
        if (seen.has(key)) return;
        seen.add(key);
        pruned.push(normalized);
    });

    pruned.sort((a, b) => new Date(b.last_used_at).getTime() - new Date(a.last_used_at).getTime());
    return pruned.slice(0, MEMBER_PROFILE_SNAPSHOT_LIMIT);
}

function getMemberProfileSnapshots() {
    const entries = parseMemberProfileSnapshotStore();
    const pruned = pruneMemberProfileSnapshots(entries);
    if (pruned.length !== entries.length) {
        writeMemberProfileSnapshotStore(pruned);
    }
    return pruned;
}

function persistMemberProfileSnapshot(data, source = 'live') {
    const member = data?.profile || data?.data || null;
    if (!member || !member.id || !member.member_code) return null;

    if (isMemberViewer()) {
        pruneMemberSnapshotsExcept(member.member_code);
    }

    const renewalStatus = getRenewalStatus();
    const snapshot = normalizeMemberProfileSnapshot({
        member_code: member.member_code,
        gender: data.gender,
        cached_at: new Date().toISOString(),
        last_used_at: new Date().toISOString(),
        source,
        profile: redactMemberProfileForOffline(member),
        is_defaulter: data.is_defaulter,
        default_date: data.default_date,
        renewal_status: renewalStatus
    });

    if (!snapshot) return null;

    const offlineState = getOfflineStateApi();
    if (offlineState && typeof offlineState.storeSnapshot === 'function') {
        offlineState.storeSnapshot(MEMBER_PROFILE_SNAPSHOT_MODULE, `${snapshot.gender}:${snapshot.member_code.toLowerCase()}`, snapshot, {
            ttlMs: MEMBER_PROFILE_SNAPSHOT_TTL_MS,
            limit: MEMBER_PROFILE_SNAPSHOT_LIMIT,
            source
        });
    } else {
        const snapshots = getMemberProfileSnapshots().filter(entry => `${entry.gender}:${entry.member_code.toLowerCase()}` !== `${snapshot.gender}:${snapshot.member_code.toLowerCase()}`);
        snapshots.unshift(snapshot);
        writeMemberProfileSnapshotStore(pruneMemberProfileSnapshots(snapshots));
    }
    return snapshot;
}

function getCachedMemberProfile(memberCode) {
    const normalizedCode = String(memberCode || '').trim().toLowerCase();
    if (!normalizedCode) return null;

    if (isMemberViewer() && normalizedCode !== String(currentViewerAuth.member_code || '').trim().toLowerCase()) {
        return null;
    }

    const offlineState = getOfflineStateApi();
    if (offlineState && typeof offlineState.getSnapshot === 'function') {
        const menSnapshot = offlineState.getSnapshot(MEMBER_PROFILE_SNAPSHOT_MODULE, `men:${normalizedCode}`);
        if (menSnapshot) return menSnapshot.payload || menSnapshot;
        const womenSnapshot = offlineState.getSnapshot(MEMBER_PROFILE_SNAPSHOT_MODULE, `women:${normalizedCode}`);
        if (womenSnapshot) return womenSnapshot.payload || womenSnapshot;
    }

    const snapshots = getMemberProfileSnapshots();
    return snapshots.find(entry => entry.member_code.toLowerCase() === normalizedCode) || null;
}

function formatSnapshotAge(cachedAt) {
    const timestamp = new Date(cachedAt).getTime();
    if (!Number.isFinite(timestamp)) return 'recently';

    const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60000));
    if (minutes < 1) return 'just now';
    if (minutes === 1) return '1 minute ago';
    if (minutes < 60) return `${minutes} minutes ago`;
    const hours = Math.floor(minutes / 60);
    if (hours === 1) return '1 hour ago';
    if (hours < 24) return `${hours} hours ago`;
    const days = Math.floor(hours / 24);
    return days === 1 ? '1 day ago' : `${days} days ago`;
}

function isSnapshotStale(cachedAt) {
    const timestamp = new Date(cachedAt).getTime();
    return Number.isFinite(timestamp) && (Date.now() - timestamp) > MEMBER_PROFILE_SNAPSHOT_STALE_MS;
}

function redactMemberProfileForOffline(member) {
    if (!member || typeof member !== 'object') return null;

    const redacted = {};
    MEMBER_PROFILE_PUBLIC_FIELDS.forEach(field => {
        if (Object.prototype.hasOwnProperty.call(member, field)) {
            redacted[field] = member[field];
        }
    });

    return {
        ...redacted,
        member_code: String(redacted.member_code || '').trim(),
        name: redacted.name || '',
        membership_type: redacted.membership_type || 'Monthly',
        monthly_fee: Number(redacted.monthly_fee || 0),
        ptf_fee: Number(redacted.ptf_fee || 0),
        join_date: redacted.join_date || null,
        status: redacted.status || 'active',
        calculated_status: redacted.calculated_status || redacted.status || 'active',
        next_fee_due_date: redacted.next_fee_due_date || null,
        total_due_amount: Number(redacted.total_due_amount || 0),
        is_checked_in: redacted.is_checked_in ?? null
    };
}

function getMemberProfileReadOnlyContext(snapshot = null) {
    const offlineState = getOfflineStateApi();
    const capability = offlineState ? offlineState.getCapabilityStatus('member-profile') : null;
    const renewalStatus = snapshot?.renewal_status || getRenewalStatus();

    return {
        capability,
        renewalStatus,
        isOffline: !Utils.isOnline(),
        isSnapshot: Boolean(snapshot),
        isReadOnly: Boolean(snapshot) || !Utils.isOnline()
    };
}

function renderMemberHistoryNotice(title, message) {
    return `
        <div class="snapshot-notice">
            <strong>${title}</strong>
            <p>${message}</p>
        </div>
    `;
}

async function fetchMemberProfile(memberCode) {
    const res = await fetch(`api/member-profile.php?code=${encodeURIComponent(memberCode)}`, { cache: 'no-store' });
    const text = await res.text();

    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (_) {}

    if (res.status === 401) {
        window.location.replace('index.html');
        throw new Error('Unauthorized');
    }
    if (!res.ok) {
        throw new Error(parsed?.message || `HTTP ${res.status}: ${text.substring(0, 200)}`);
    }
    if (!parsed) {
        throw new Error('Invalid response from server');
    }
    return parsed;
}

function buildSnapshotProfileData(snapshot) {
    if (!snapshot) return null;
    const profile = redactMemberProfileForOffline(snapshot.profile || snapshot.data || snapshot);

    return {
        success: true,
        profile,
        gender: snapshot.gender,
        is_defaulter: snapshot.is_defaulter,
        default_date: snapshot.default_date,
        is_snapshot: true,
        read_only: true,
        snapshot_at: snapshot.cached_at,
        snapshot_age: formatSnapshotAge(snapshot.cached_at),
        snapshot_stale: isSnapshotStale(snapshot.cached_at),
        snapshot_source: snapshot.source || 'snapshot',
        renewal_status: snapshot.renewal_status || null
    };
}

function focusLookupInputAfterRender(clear = true) {
    focusLookupInput({ clear, select: !clear });
}

function getMemberProfileErrorMessage(error, fallbackPrefix) {
    const message = String(error?.message || error || '');
    if (/Failed to fetch|NetworkError|network error/i.test(message)) {
        return 'Member profile lookup is unavailable right now. Please check the connection and try again.';
    }
    return fallbackPrefix ? `${fallbackPrefix}: ${message}` : message;
}

async function handleLookup() {
    if (isMemberViewer()) return;

    const lookupInput = getLookupInput();
    const memberCode = lookupInput ? lookupInput.value.trim() : '';

    if (!memberCode) {
        Utils.showNotification('Please enter member code.', 'error');
        focusLookupInput({ select: true });
        return;
    }

    const loadedProfile = await loadMemberProfile(memberCode);
    if (!loadedProfile || !loadedProfile.profile) {
        focusLookupInput({ select: true });
        return;
    }

    const member = loadedProfile.profile;
    const memberId = member.id;
    const memberGender = loadedProfile.gender;

    if (!memberId || !memberGender) {
        Utils.showNotification('Invalid member data', 'error');
        focusLookupInput({ select: true });
        return;
    }

    // Front-desk lookup records attendance check-in on scan/lookup
    try {
        const attendancePayload = { member_id: memberId, gender: memberGender };

        const submitCheckIn = window.AttendanceOutbox && typeof window.AttendanceOutbox.submitCheckIn === 'function'
            ? window.AttendanceOutbox.submitCheckIn(attendancePayload)
            : fetch('api/attendance-checkin.php?action=checkin', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(attendancePayload)
            }).then(async res => {
                const text = await res.text();
                if (!res.ok) {
                    try { return JSON.parse(text); } catch { throw new Error('Network error: ' + text.substring(0, 100)); }
                }
                return text ? JSON.parse(text) : { success: false, message: 'Empty response' };
            });

        const result = await submitCheckIn;
        if (result.queued) {
            Utils.showNotification('Check-in saved offline. It will replay automatically when the connection returns.', 'warning');
            if (window.AttendanceOutbox) window.AttendanceOutbox.refreshPanels();
            focusLookupInput({ clear: true });
            return;
        }

        if (result.success) {
            Utils.showNotification('Member checked in successfully.', 'success');
            focusLookupInput({ clear: true });
            loadMemberProfile(memberCode);
        } else {
            Utils.showNotification(result.message || 'Profile opened.', 'info');
            focusLookupInput({ clear: true });
            loadMemberProfile(memberCode);
        }
    } catch (error) {
        console.error('Check-in error:', error);
        Utils.showNotification('Profile opened (check-in had an issue).', 'warning');
        focusLookupInput({ clear: true });
        loadMemberProfile(memberCode);
    }
}

async function loadMemberProfile(searchTerm) {
    const contentDiv = document.getElementById('memberContent');
    contentDiv.innerHTML = '<div class="mp-loading-state"><i class="fa-solid fa-spinner fa-spin"></i><span>Loading profile…</span></div>';

    const memberCode = String(searchTerm || '').trim();
    if (!memberCode) {
        contentDiv.innerHTML = '<div class="error">Please enter a member code.</div>';
        return null;
    }

    // Strict client-side guard: logged-in members can never request another code.
    if (isMemberViewer() && memberCode.toLowerCase() !== String(currentViewerAuth.member_code || '').trim().toLowerCase()) {
        contentDiv.innerHTML = '<div class="error">Access denied: you can only view your own profile.</div>';
        return null;
    }

    if (!Utils.isOnline()) {
        const cachedSnapshot = getCachedMemberProfile(memberCode);
        if (cachedSnapshot) {
            const snapshotData = buildSnapshotProfileData(cachedSnapshot);
            if (snapshotData) {
                renderMemberProfile(snapshotData);
                Utils.showNotification('Showing a cached, read-only profile.', 'warning');
                focusLookupInputAfterRender(true);
                return snapshotData;
            }
        }

        const renewalStatus = getRenewalStatus();
        Utils.renderOfflineNotice(
            contentDiv,
            'Member profile offline',
            `Offline view only works for a profile already opened on this device.${renewalStatus && renewalStatus.status !== 'fresh' ? ' ' + renewalStatus.message : ''}`
        );
        focusLookupInput({ select: true });
        return null;
    }

    try {
        const data = await fetchMemberProfile(memberCode);
        if (data && data.success) {
            const offlineState = getOfflineStateApi();
            if (offlineState && typeof offlineState.recordOnlineSuccess === 'function') {
                offlineState.recordOnlineSuccess('member-profile', { source: 'loadMemberProfile', member_code: memberCode, read_only: true });
            }
            persistMemberProfileSnapshot(data, 'live');
            renderMemberProfile(data);
            focusLookupInputAfterRender(true);
            return data;
        }

        contentDiv.innerHTML = `<div class="error">${escapeProfileHtml(data?.message || 'Member not found')}</div>`;
        Utils.showNotification(data?.message || 'Member not found.', 'error');
        focusLookupInput({ select: true });
        return null;
    } catch (err) {
        console.error('Profile error:', err);

        const cachedSnapshot = getCachedMemberProfile(memberCode);
        if (cachedSnapshot) {
            const snapshotData = buildSnapshotProfileData(cachedSnapshot);
            if (snapshotData) {
                renderMemberProfile(snapshotData);
                Utils.showNotification('Loaded a cached, read-only snapshot because live lookup failed.', 'warning');
                focusLookupInputAfterRender(true);
                return snapshotData;
            }
        }

        const message = getMemberProfileErrorMessage(err, 'Could not open member profile');
        contentDiv.innerHTML = `<div class="error">${escapeProfileHtml(message)}</div>`;
        Utils.showNotification(message, 'error');
        focusLookupInput({ select: true });
        return null;
    }
}

function loadMemberPayments(memberId) {
    const historyContainer = document.getElementById('feeHistoryContainer');
    if (!historyContainer) return;

    historyContainer.innerHTML = '<div class="loading-small">Loading payment history...</div>';

    if (currentMemberData?.isSnapshot) {
        historyContainer.innerHTML = '<div class="error-small">Payment history is not cached offline.</div>';
        return;
    }
    if (!Utils.isOnline()) {
        historyContainer.innerHTML = '<div class="error-small">Payment history is unavailable offline.</div>';
        return;
    }

    const memberCode = currentMemberData?.code || '';
    const cacheBuster = new Date().getTime();

    fetch(`api/member-profile.php?action=payments&code=${encodeURIComponent(memberCode)}&member_id=${memberId}&_=${cacheBuster}`)
        .then(res => res.json())
        .then(data => {
            if (data.success) {
                allMemberPayments = data.data || [];
                historyContainer.innerHTML = renderFeeHistory(allMemberPayments);
            } else {
                historyContainer.innerHTML = '<div class="error-small">Failed to load payments</div>';
            }
        })
        .catch(err => {
            console.error('Payments load error:', err);
            historyContainer.innerHTML = `<div class="error-small">Error: ${escapeProfileHtml(err.message)}</div>`;
        });
}

function loadMemberAttendance(memberId) {
    const calendarContainer = document.getElementById('attendanceCalendar');
    if (!calendarContainer) return;

    if (currentMemberData?.isSnapshot) {
        calendarContainer.innerHTML = '<div class="error-small">Attendance history is not cached offline.</div>';
        return;
    }
    if (!Utils.isOnline()) {
        calendarContainer.innerHTML = '<div class="error-small">Attendance calendar is unavailable offline.</div>';
        return;
    }

    const memberCode = currentMemberData?.code || '';
    const year = new Date().getFullYear();
    const month = new Date().getMonth() + 1;

    fetch(`api/member-profile.php?action=attendance&code=${encodeURIComponent(memberCode)}&member_id=${memberId}&year=${year}&month=${month}`)
        .then(res => res.json())
        .then(data => {
            if (data.success) {
                calendarContainer.innerHTML = renderAttendanceCalendar(year, month, data.calendar, currentMemberData.defaultDate);
            }
        })
        .catch(err => console.error('Attendance load error:', err));
}

async function logoutMemberProfile() {
    try {
        await fetch('api/auth.php?action=logout', {
            method: 'POST',
            keepalive: true
        });
    } catch (err) {
        console.error('Logout error:', err);
    } finally {
        sessionStorage.removeItem('gym_last_role');
        sessionStorage.removeItem('gym_last_username');
        sessionStorage.removeItem('gym_last_member_code');
        sessionStorage.removeItem('gym_last_gender');
        clearMemberProfileSnapshotStore();
        await Utils.clearSensitiveCaches();
        window.location.replace('index.html');
    }
}

function renderMemberProfile(data) {
    const member = data.profile || data.data;
    const gender = data.gender || window.MEMBER_GENDER;
    const isSnapshot = Boolean(data.is_snapshot);
    const snapshotAt = data.snapshot_at || null;
    const snapshotAge = data.snapshot_age || (snapshotAt ? formatSnapshotAge(snapshotAt) : null);
    const snapshotStale = Boolean(data.snapshot_stale);
    const isDefaulter = Boolean(data.is_defaulter);
    const defaultDate = data.default_date || member.next_fee_due_date || null;
    const offlineContext = getMemberProfileReadOnlyContext(isSnapshot ? data : null);
    const renewalStatus = offlineContext.renewalStatus;
    const capabilityNotice = offlineContext.capability && window.OfflineState && typeof window.OfflineState.renderCapabilityNotice === 'function' && (!offlineContext.capability.online || (renewalStatus && renewalStatus.status !== 'fresh'))
        ? window.OfflineState.renderCapabilityNotice('member-profile', {
            title: isSnapshot ? 'Read-only cached profile' : 'Offline renewal status',
            body: isSnapshot
                ? `${offlineContext.capability.message} This cached profile only keeps redacted identity and renewal fields.`
                : offlineContext.capability.message
        })
        : '';
    const renewalNote = !isSnapshot && renewalStatus && renewalStatus.status !== 'fresh'
        ? `<div class="snapshot-banner__body snapshot-banner__body--small" style="margin-top:0.5rem;color:${renewalStatus.status === 'expired' ? '#fca5a5' : '#fde68a'};">${renewalStatus.message}</div>`
        : '';
    const snapshotRenewalNote = isSnapshot && data.renewal_status && data.renewal_status.message
        ? `<div class="snapshot-banner__body snapshot-banner__body--small" style="margin-top:0.5rem;color:${data.renewal_status.status === 'expired' ? '#fca5a5' : '#fde68a'};">Synced when renewal was ${String(data.renewal_status.label || 'offline renewal status').toLowerCase()}. ${data.renewal_status.message}</div>`
        : '';

    currentMemberData = {
        id: member.id,
        code: member.member_code,
        gender: gender,
        isDefaulter: isDefaulter,
        status: member.status,
        next_fee_due_date: member.next_fee_due_date || null,
        defaultDate,
        isSnapshot,
        snapshotAt,
        snapshotAge,
        snapshotStale,
        source: isSnapshot ? 'snapshot' : 'live',
        readOnly: isSnapshot,
        renewalStatus: renewalStatus || null
    };

    allMemberPayments = isSnapshot ? [] : (data.payments || []);
    currentPaymentPage = 1;

    const year = Number(data.attendance?.year || new Date().getFullYear());
    const month = Number(data.attendance?.month || (new Date().getMonth() + 1));
    const attendanceCalendar = isSnapshot ? null : (data.attendance?.calendar || {});

    const visitsCount = attendanceCalendar
        ? Object.values(attendanceCalendar).filter(v => Number(v) > 0).length
        : 0;
    const now = new Date();
    const todayLocalStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const checkedInToday = Boolean(attendanceCalendar && Number(attendanceCalendar[todayLocalStr]) > 0) || Number(member.is_checked_in) === 1;

    const baseMonthlyFee = Number(member.monthly_fee || 0);
    const coachingFee = Number(member.ptf_fee || 0);
    const planTotalFee = baseMonthlyFee + coachingFee;
    const balanceDue = Number(member.total_due_amount || 0);
    const effectiveStatus = member.calculated_status || member.status || 'active';

    const snapshotBanner = isSnapshot ? `
        <div class="snapshot-banner ${snapshotStale ? 'snapshot-banner--stale' : 'snapshot-banner--offline'}">
            <div class="snapshot-banner__title">${snapshotStale ? 'Stale read-only offline snapshot' : 'Read-only offline snapshot'}</div>
            <div class="snapshot-banner__body">
                Cached ${snapshotAge || 'recently'}. Live profile reads are unavailable right now.
            </div>
            ${snapshotRenewalNote}
            ${renewalNote}
        </div>
    ` : '';

    const paymentHistoryHtml = isSnapshot
        ? renderMemberHistoryNotice(
            'Payment history is not cached offline.',
            'Reconnect to see the latest receipts, dues, and payment history.'
        )
        : renderFeeHistory(allMemberPayments);

    const attendanceCalendarHtml = isSnapshot
        ? renderMemberHistoryNotice(
            'Attendance history is not cached offline.',
            'Reconnect to refresh this month’s attendance calendar.'
        )
        : renderAttendanceCalendar(year, month, attendanceCalendar, defaultDate);

    const planSummaryText = coachingFee > 0
        ? `${Utils.formatCurrency(baseMonthlyFee)} + ${Utils.formatCurrency(coachingFee)} Coaching`
        : `${Utils.formatCurrency(baseMonthlyFee)} / month`;

    const dueAlertHtml = (balanceDue > 0 || isDefaulter) ? `
        <div class="mp-due-alert">
            <strong><i class="fa-solid fa-triangle-exclamation"></i> ${balanceDue > 0 ? `Balance Due: ${Utils.formatCurrency(balanceDue)}` : 'Renewal / Fee Overdue'}</strong>
            <span>${member.next_fee_due_date ? `Due date: ${Utils.formatDate(member.next_fee_due_date)}` : 'Please clear your dues at the front desk.'}</span>
        </div>
    ` : '';

    const avatarHtml = (!isSnapshot && member.profile_image)
        ? `<img src="${escapeProfileHtml(member.profile_image)}" alt="${escapeProfileHtml(member.name || 'Member')}">`
        : `<span class="mp-avatar-fallback">${escapeProfileHtml((member.name || 'M').charAt(0).toUpperCase())}</span>`;

    const cardAlertClass = (balanceDue > 0 || isDefaulter) ? ' mp-identity-card--alert' : '';

    const html = `
        <div class="mp-shell">
            ${capabilityNotice}
            ${snapshotBanner}

            <div class="mp-grid">
                <!-- Left Column: Compact Member Identity -->
                <aside class="mp-sidebar">
                    <div class="mp-identity-card${cardAlertClass}" id="profileCard">
                        <div class="mp-identity-head">
                            <div class="mp-avatar">${avatarHtml}</div>
                            <div class="mp-identity-title">
                                <h1 class="mp-member-name">${escapeProfileHtml(member.name || 'Member')}</h1>
                                <div class="mp-badges-row">
                                    <span class="mp-code-pill">${escapeProfileHtml(member.member_code)}</span>
                                    <span class="status-badge status-${escapeProfileHtml(effectiveStatus)}">${escapeProfileHtml(effectiveStatus)}</span>
                                </div>
                            </div>
                        </div>

                        <div class="mp-info-list">
                            <div class="mp-info-row">
                                <span class="mp-info-label">Plan</span>
                                <span class="mp-info-val">${escapeProfileHtml(member.membership_type || 'Monthly')}</span>
                            </div>
                            <div class="mp-info-row">
                                <span class="mp-info-label">Monthly Fee</span>
                                <span class="mp-info-val">${Utils.formatCurrency(planTotalFee)}</span>
                            </div>
                            <div class="mp-info-row">
                                <span class="mp-info-label">Joined</span>
                                <span class="mp-info-val">${Utils.formatDate(member.join_date)}</span>
                            </div>
                            ${member.next_fee_due_date ? `
                            <div class="mp-info-row">
                                <span class="mp-info-label">Next Fee Due</span>
                                <span class="mp-info-val">${Utils.formatDate(member.next_fee_due_date)}</span>
                            </div>` : ''}
                            ${!isSnapshot && member.phone ? `
                            <div class="mp-info-row">
                                <span class="mp-info-label">Phone</span>
                                <span class="mp-info-val">${escapeProfileHtml(member.phone)}</span>
                            </div>` : ''}
                            ${!isSnapshot && member.email ? `
                            <div class="mp-info-row">
                                <span class="mp-info-label">Email</span>
                                <span class="mp-info-val">${escapeProfileHtml(member.email)}</span>
                            </div>` : ''}
                            ${!isSnapshot && member.address ? `
                            <div class="mp-info-row">
                                <span class="mp-info-label">Address</span>
                                <span class="mp-info-val">${escapeProfileHtml(member.address)}</span>
                            </div>` : ''}
                            ${!isSnapshot ? `
                            <div class="mp-info-row">
                                <span class="mp-info-label">RFID Card</span>
                                <span class="mp-info-val ${member.nfc_uid ? 'mp-info-mono' : ''}">${member.nfc_uid ? escapeProfileHtml(member.nfc_uid) : 'Not assigned'}</span>
                            </div>` : ''}
                            ${isSnapshot ? `
                            <div class="mp-info-row">
                                <span class="mp-info-label">Cached</span>
                                <span class="mp-info-val">${escapeProfileHtml(snapshotAge || 'recently')}</span>
                            </div>` : ''}
                        </div>

                        ${dueAlertHtml}
                    </div>
                </aside>

                <!-- Right Column: KPIs + Calendar + Payment History -->
                <div class="mp-main">
                    <section class="mp-kpi-grid" aria-label="Summary metrics">
                        <div class="mp-kpi-card">
                            <span class="mp-kpi-label">Membership Plan</span>
                            <div class="mp-kpi-value">${escapeProfileHtml(member.membership_type || 'Monthly')}</div>
                            <span class="mp-kpi-sub">${planSummaryText}</span>
                        </div>

                        <div class="mp-kpi-card">
                            <span class="mp-kpi-label">Attendance This Month</span>
                            <div class="mp-kpi-action-row">
                                <div class="mp-kpi-value">${visitsCount} ${visitsCount === 1 ? 'Visit' : 'Visits'}</div>
                                <button class="btn btn-primary mp-checkin-btn" onclick="checkInAttendance()">
                                    <i class="fa-solid fa-check"></i> ${checkedInToday ? 'Check In Again' : 'Mark Check-In'}
                                </button>
                            </div>
                            <span class="mp-kpi-sub">${checkedInToday ? 'Checked in today' : 'Tap to mark today’s visit'}</span>
                        </div>

                        <div class="mp-kpi-card">
                            <span class="mp-kpi-label">Balance Due</span>
                            <div class="mp-kpi-value ${balanceDue > 0 ? 'mp-kpi-value--red' : 'mp-kpi-value--green'}">
                                ${balanceDue > 0 ? Utils.formatCurrency(balanceDue) : 'Paid'}
                            </div>
                            <span class="mp-kpi-sub">${member.next_fee_due_date ? `Next due: ${Utils.formatDate(member.next_fee_due_date)}` : 'Account up to date'}</span>
                        </div>
                    </section>

                    <div data-attendance-outbox-panel aria-live="polite"></div>

                    <div class="mp-workspace-grid">
                        <section class="mp-panel">
                            <div class="mp-panel-head">
                                <h2>Attendance</h2>
                                <span class="mp-panel-sub">Monthly Log</span>
                            </div>
                            <div class="attendance-calendar" id="attendanceCalendar">
                                ${attendanceCalendarHtml}
                            </div>
                            ${!isSnapshot ? `
                            <div class="mp-cal-legend">
                                <span class="mp-legend-item"><span class="mp-dot mp-dot--present"></span> Present</span>
                                <span class="mp-legend-item"><span class="mp-dot mp-dot--absent"></span> Missed</span>
                                <span class="mp-legend-item"><span class="mp-dot mp-dot--today"></span> Today</span>
                                <span class="mp-legend-item"><span class="mp-dot mp-dot--due"></span> Due Date</span>
                            </div>` : ''}
                        </section>

                        <section class="mp-panel">
                            <div class="mp-panel-head">
                                <h2>Payment History</h2>
                                <span class="mp-panel-sub">${allMemberPayments.length} ${allMemberPayments.length === 1 ? 'Receipt' : 'Receipts'}</span>
                            </div>
                            <div class="fee-history" id="feeHistoryContainer">
                                ${paymentHistoryHtml}
                            </div>
                        </section>
                    </div>
                </div>
            </div>

            <!-- Coaching (only rendered for members with an assigned trainer) -->
            <div id="coachingContainer"></div>
        </div>
    `;

    document.getElementById('memberContent').innerHTML = html;
    if (window.AttendanceOutbox && typeof window.AttendanceOutbox.refreshPanels === 'function') {
        window.AttendanceOutbox.refreshPanels();
    }

    if (!isSnapshot && Utils.isOnline() && window.MemberCoaching) {
        window.MemberCoaching.mount(document.getElementById('coachingContainer'), member.member_code);
    }
}

function renderAttendanceCalendar(year, month, attendanceData, defaultDate = null) {
    const firstDay = new Date(year, month - 1, 1);
    const lastDay = new Date(year, month, 0);
    const daysInMonth = lastDay.getDate();
    const startDayOfWeek = firstDay.getDay();

    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];

    let html = `
        <div class="calendar-header">
            <h3>${monthNames[month - 1]} ${year}</h3>
        </div>
        <div class="calendar-grid">
            <div class="calendar-weekday">Sun</div>
            <div class="calendar-weekday">Mon</div>
            <div class="calendar-weekday">Tue</div>
            <div class="calendar-weekday">Wed</div>
            <div class="calendar-weekday">Thu</div>
            <div class="calendar-weekday">Fri</div>
            <div class="calendar-weekday">Sat</div>
    `;

    for (let i = 0; i < startDayOfWeek; i++) {
        html += '<div class="calendar-day empty"></div>';
    }

    const today = new Date();
    const currentYear = today.getFullYear();
    const currentMonth = today.getMonth() + 1;
    const currentDay = today.getDate();
    const todayStr = `${currentYear}-${String(currentMonth).padStart(2, '0')}-${String(currentDay).padStart(2, '0')}`;

    let defaultDateStr = null;
    if (defaultDate) {
        const defaultDateObj = new Date(defaultDate);
        if (defaultDateObj.getFullYear() === year && defaultDateObj.getMonth() + 1 === month) {
            defaultDateStr = `${year}-${String(month).padStart(2, '0')}-${String(defaultDateObj.getDate()).padStart(2, '0')}`;
        }
    }

    for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        const isToday = dateStr === todayStr;
        const isDefaultDate = dateStr === defaultDateStr;
        const isFuture = (year > currentYear) ||
            (year === currentYear && month > currentMonth) ||
            (year === currentYear && month === currentMonth && day > currentDay);

        let dayClass = '';
        if (isDefaultDate) {
            dayClass = 'default-date';
        }

        if (isToday) {
            dayClass = 'today';
            if (!isFuture) {
                const hasAttendance = attendanceData[dateStr] && attendanceData[dateStr] > 0;
                dayClass += hasAttendance ? ' present' : ' absent';
            }
            if (isDefaultDate) {
                dayClass += ' default-date';
            }
        } else if (isFuture) {
            if (!isDefaultDate) dayClass = 'future';
        } else if (!isDefaultDate) {
            const hasAttendance = attendanceData[dateStr] && attendanceData[dateStr] > 0;
            dayClass = hasAttendance ? 'present' : 'absent';
        }

        html += `
            <div class="calendar-day ${dayClass}">
                <span class="day-number">${day}</span>
                ${isToday ? '<span class="today-indicator">Today</span>' : ''}
            </div>
        `;
    }

    html += '</div>';
    return html;
}

function checkInAttendance() {
    if (!currentMemberData) {
        Utils.showNotification('Member data is not loaded yet.', 'error');
        return;
    }

    playBeepSound();

    const attendancePayload = {
        member_id: currentMemberData.id,
        gender: currentMemberData.gender
    };

    const submitCheckIn = window.AttendanceOutbox && typeof window.AttendanceOutbox.submitCheckIn === 'function'
        ? window.AttendanceOutbox.submitCheckIn(attendancePayload)
        : fetch('api/attendance-checkin.php?action=checkin', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(attendancePayload)
        }).then(async res => {
            const text = await res.text();
            if (!res.ok) {
                try { return JSON.parse(text); } catch { throw new Error('Network error: ' + text.substring(0, 100)); }
            }
            return text ? JSON.parse(text) : { success: false, message: 'Empty response' };
        });

    submitCheckIn
        .then(data => {
            if (data.queued) {
                Utils.showNotification('Check-in saved offline. It will replay automatically when the connection returns.', 'warning');
                if (window.AttendanceOutbox) window.AttendanceOutbox.refreshPanels();
                focusLookupInput({ clear: true });
                return;
            }

            if (data.success) {
                Utils.showNotification('Member checked in successfully.', 'success');
                focusLookupInput({ clear: true });
                setTimeout(() => {
                    loadMemberProfile(currentMemberData.code);
                }, 500);
            } else {
                Utils.showNotification(data.message || 'Failed to record check-in', 'error');
                focusLookupInput({ select: true });
            }
        })
        .catch(err => {
            console.error('Check-in error:', err);
            Utils.showNotification('Failed to record check-in: ' + err.message, 'error');
            focusLookupInput({ select: true });
        });
}

function playBeepSound() {
    try {
        const audioContext = new (window.AudioContext || window.webkitAudioContext)();
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();
        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        oscillator.frequency.value = 800;
        oscillator.type = 'sine';
        gainNode.gain.setValueAtTime(0.3, audioContext.currentTime);
        gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.3);
        oscillator.start(audioContext.currentTime);
        oscillator.stop(audioContext.currentTime + 0.3);
    } catch (_) {}
}

function renderFeeHistory(payments) {
    if (!payments || payments.length === 0) {
        return `
            <div class="mp-empty-payments">
                <i class="fa-solid fa-receipt"></i>
                <strong style="color: var(--text-primary);">No payments recorded yet</strong>
                <span>Receipts will appear here as soon as fees are collected.</span>
            </div>
        `;
    }

    const sortedPayments = [...payments].sort((a, b) => new Date(b.payment_date) - new Date(a.payment_date));
    const totalPages = Math.ceil(sortedPayments.length / PAYMENTS_PER_PAGE);
    const startIndex = (currentPaymentPage - 1) * PAYMENTS_PER_PAGE;
    const visiblePayments = sortedPayments.slice(startIndex, startIndex + PAYMENTS_PER_PAGE);

    let html = `
        <table class="fee-table">
            <thead>
                <tr>
                    <th>Date</th>
                    <th>Amount</th>
                    <th>Method</th>
                    <th>Remaining</th>
                    <th>Due Date</th>
                    <th>Invoice #</th>
                    <th>Status</th>
                </tr>
            </thead>
            <tbody>
                ${visiblePayments.map(p => {
                    const remainingDue = parseFloat(p.remaining_amount) || 0;
                    return `
                        <tr>
                            <td>${Utils.formatDate(p.payment_date)}</td>
                            <td><strong>${Utils.formatCurrency(p.amount)}</strong></td>
                            <td>${escapeProfileHtml(p.payment_method || 'Cash')}</td>
                            <td>${remainingDue > 0 ? `<span style="color:#f87171;font-weight:700;">${Utils.formatCurrency(remainingDue)}</span>` : '<span style="color:#4ade80;font-weight:600;">Paid</span>'}</td>
                            <td>${p.due_date ? Utils.formatDate(p.due_date) : '—'}</td>
                            <td style="font-family:monospace;font-size:0.8rem;">${escapeProfileHtml(p.invoice_number || '—')}</td>
                            <td><span class="status-badge status-${escapeProfileHtml(p.status || 'completed')}">${escapeProfileHtml(p.status || 'completed')}</span></td>
                        </tr>
                    `;
                }).join('')}
            </tbody>
        </table>
    `;

    if (totalPages > 1) {
        html += `
            <div class="pagination" style="display:flex;justify-content:center;gap:0.75rem;margin-top:0.9rem;align-items:center;">
                <button class="btn btn-sm btn-secondary" onclick="changePaymentPage(-1)" ${currentPaymentPage === 1 ? 'disabled' : ''}>&laquo; Prev</button>
                <span style="color:var(--text-secondary);font-size:0.84rem;">Page ${currentPaymentPage} of ${totalPages}</span>
                <button class="btn btn-sm btn-secondary" onclick="changePaymentPage(1)" ${currentPaymentPage === totalPages ? 'disabled' : ''}>Next &raquo;</button>
            </div>
        `;
    }

    return html;
}

function changePaymentPage(direction) {
    const totalPages = Math.ceil(allMemberPayments.length / PAYMENTS_PER_PAGE);
    const newPage = currentPaymentPage + direction;

    if (newPage >= 1 && newPage <= totalPages) {
        currentPaymentPage = newPage;
        const container = document.getElementById('feeHistoryContainer');
        if (container) {
            container.innerHTML = renderFeeHistory(allMemberPayments);
        }
    }
}
