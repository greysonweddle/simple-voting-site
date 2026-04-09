let socket = null;
let currentUser = null;
let allUsers = [];
let voteInProgress = false;
let userVoted = false;
let voteDuration = 0;
let voteStartTime = 0;
let eligibleVoters = [];
let voteHistory = [];
let sidebarRoster = [];
let currentChairEmail = '';
let selectedChairTargetKey = '';
let abstainReasons = [];
let isIndefiniteVote = false;
let runtimeConfig = {
    appBasePath: '',
    socketIoPath: '/socket.io',
    authLoginUrlPath: '/auth/login-url',
    authClearPath: '/auth/clear'
};
const expandedHistoryIds = new Set();

document.addEventListener('DOMContentLoaded', () => {
    setupEventListeners();
    initializeApp();
});

function setupEventListeners() {
    document.getElementById('loginBtn').addEventListener('click', handleLoginClick);
    document.getElementById('startVoteBtn').addEventListener('click', handleStartVote);
    document.getElementById('transferChairBtn').addEventListener('click', handleTransferChair);
    document.getElementById('submitAbstainBtn').addEventListener('click', submitAbstainVote);
    document.getElementById('endVoteEarlyBtn').addEventListener('click', handleEndVoteEarly);
    document.getElementById('sidebarToggleBtn').addEventListener('click', toggleMobileSidebar);
    document.getElementById('sidebarCloseBtn').addEventListener('click', closeMobileSidebar);
    document.getElementById('sidebarBackdrop').addEventListener('click', closeMobileSidebar);
    window.addEventListener('resize', handleViewportResize);

    // Clear transient sidebar messages after the next interaction.
    document.addEventListener('click', clearSidebarStatusOnInteraction, true);
    document.addEventListener('keydown', clearSidebarStatusOnInteraction, true);

    document.querySelectorAll('.btn-vote').forEach((btn) => {
        btn.addEventListener('click', (e) => handleCastVote(e.target.dataset.vote));
    });
}

async function handleLoginClick() {
    try {
        const response = await fetch(runtimeConfig.authLoginUrlPath, {
            method: 'GET',
            credentials: 'include'
        });

        if (!response.ok) {
            throw new Error('Unable to start Microsoft sign-in');
        }

        const payload = await response.json();
        if (!payload?.authUrl) {
            throw new Error('Missing authorization URL');
        }

        window.location.href = payload.authUrl;
    } catch (error) {
        showVoteStatus(error.message || 'Unable to start sign-in. Please try again.', 'error');
    }
}

async function initializeApp() {
    showLoadingScreen();
    await loadRuntimeConfig();
    initializeSocket();
}

async function loadRuntimeConfig() {
    const configUrlCandidates = ['client-config', './client-config', '/client-config'];

    try {
        for (const url of configUrlCandidates) {
            const response = await fetch(url, {
                method: 'GET',
                credentials: 'include'
            });

            if (!response.ok) {
                continue;
            }

            const payload = await response.json();
            runtimeConfig = {
                ...runtimeConfig,
                ...payload
            };
            return;
        }
    } catch (error) {
        // Keep safe defaults so local development continues to work.
    }
}

function initializeSocket() {
    if (socket) {
        if (!socket.connected) {
            socket.connect();
        }
        return;
    }

    socket = io({
        path: runtimeConfig.socketIoPath,
        withCredentials: true,
        autoConnect: false
    });

    socket.on('connect', () => {
        setConnectionStatus('Connected. Restoring session...', 'info');
        socket.emit('authenticate');
    });

    socket.on('disconnect', () => {
        setConnectionStatus('Connection lost. Trying to reconnect...', 'error');
        disableVotingButtons();
    });

    socket.on('connect_error', () => {
        setConnectionStatus('Unable to reach the server. Retrying...', 'error');
        disableVotingButtons();
    });

    if (socket.io) {
        socket.io.on('reconnect_attempt', () => {
            setConnectionStatus('Reconnecting...', 'warning');
            disableVotingButtons();
        });
    }

    socket.on('auth_success', (payload) => {
        currentUser = payload.user;
        allUsers = [];
        voteHistory = payload.voteHistory || [];
        sidebarRoster = payload.roster || [];
        currentChairEmail = (payload.currentChairEmail || '').toLowerCase();
        abstainReasons = payload.abstainReasons || [];
        selectedChairTargetKey = '';

        showMainScreen();
        syncRolePanels();
        updateUsersList();
        renderVoteHistory();

        if (payload.currentVote) {
            applyVoteState(payload.currentVote);
        } else {
            hideActiveVoteOverlay();
        }

        clearConnectionStatus();
    });

    socket.on('auth_failed', (message) => {
        handleInvalidAuthToken(message || 'Unauthorized');
    });

    socket.on('users_updated', (users) => {
        allUsers = users || [];
        updateUsersList();
    });

    socket.on('chair_transferred', (payload) => {
        currentChairEmail = (payload.currentChairEmail || '').toLowerCase();
        sidebarRoster = payload.roster || sidebarRoster;

        if (currentUser) {
            currentUser.role = resolveRoleForEmail(currentUser.email);
            currentUser.canVote = canCurrentUserVote();
        }

        selectedChairTargetKey = '';
        syncRolePanels();
        updateUsersList();
        renderVoteHistory();
        setSidebarStatus(`Chair transferred to ${payload.transfer?.to?.displayName || payload.currentChairEmail}`, 'success');
    });

    socket.on('vote_started', (voteData) => {
        applyVoteState(voteData);
    });

    socket.on('vote_recorded', (payload) => {
        const voteValue = typeof payload === 'string' ? payload : payload?.vote;
        const isRecast = typeof payload === 'object' && !!payload?.isRecast;
        userVoted = true;
        if (isRecast) {
            showVoteStatus(`Vote updated: ${voteValue}`, 'success');
        } else {
            showVoteStatus(`Vote recorded: ${voteValue}`, 'success');
        }
    });

    socket.on('vote_ended', () => {
        voteInProgress = false;
        clearVoteTimer();
        hideActiveVoteOverlay();
        setHistoryHint('Vote concluded. The latest result appears at the top of history.');
    });

    socket.on('vote_history_updated', (history) => {
        voteHistory = history || [];
        renderVoteHistory();
    });

    socket.on('error', (message) => {
        showVoteStatus(`Error: ${message}`, 'error');
        setSidebarStatus(message, 'error');
    });

    socket.connect();
}

function handleInvalidAuthToken(message) {
    fetch(runtimeConfig.authClearPath, {
        method: 'GET',
        credentials: 'include'
    }).catch(() => {
        // best-effort cookie clear
    });

    if (socket) {
        socket.disconnect();
        socket = null;
    }

    showLoginScreen();
}

function showMainScreen() {
    document.getElementById('loadingScreen').classList.remove('active');
    document.getElementById('loginScreen').classList.remove('active');
    document.getElementById('mainScreen').classList.add('active');
    document.getElementById('historyShell').classList.remove('hidden');
    closeMobileSidebar();
}

function showLoginScreen() {
    document.getElementById('loadingScreen').classList.remove('active');
    document.getElementById('mainScreen').classList.remove('active');
    document.getElementById('loginScreen').classList.add('active');
    closeMobileSidebar();
}

function showLoadingScreen() {
    document.getElementById('mainScreen').classList.remove('active');
    document.getElementById('loginScreen').classList.remove('active');
    document.getElementById('loadingScreen').classList.add('active');
    closeMobileSidebar();
}

function toggleMobileSidebar() {
    if (!isMobileViewport()) {
        return;
    }

    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    const toggleBtn = document.getElementById('sidebarToggleBtn');
    const isOpen = sidebar.classList.toggle('mobile-open');

    backdrop.classList.toggle('hidden', !isOpen);
    toggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
}

function closeMobileSidebar() {
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    const toggleBtn = document.getElementById('sidebarToggleBtn');

    if (!sidebar || !backdrop || !toggleBtn) {
        return;
    }

    sidebar.classList.remove('mobile-open');
    backdrop.classList.add('hidden');
    toggleBtn.setAttribute('aria-expanded', 'false');
}

function handleViewportResize() {
    if (!isMobileViewport()) {
        closeMobileSidebar();
    }
}

function isMobileViewport() {
    return window.matchMedia('(max-width: 768px)').matches;
}

function syncRolePanels() {
    const isChair = isCurrentChair();
    document.getElementById('voteControlPanel').classList.toggle('hidden', !isChair);
    document.getElementById('chairTransferControls').classList.toggle('hidden', !isChair);
    renderChairTransferState();
}

function updateUsersList() {
    const usersList = document.getElementById('usersList');
    usersList.innerHTML = '';

    const mergedUsers = getMergedSidebarUsers();
    mergedUsers.forEach((user) => usersList.appendChild(createUserElement(user)));
    renderChairTransferState();
}

function getMergedSidebarUsers() {
    const rosterByKey = new Map((sidebarRoster || []).map((user) => [normalizeUserKey(user), { ...user }]));
    const liveViewers = [];

    allUsers.forEach((user) => {
        const key = normalizeUserKey(user);
        if (rosterByKey.has(key)) {
            const existing = rosterByKey.get(key);
            rosterByKey.set(key, {
                ...existing,
                ...user,
                displayName: existing.displayName || user.displayName || user.email,
                status: 'online'
            });
        } else {
            liveViewers.push({ ...user, role: 'viewer', status: 'online' });
        }
    });

    const fixed = Array.from(rosterByKey.values()).map((user) => {
        const normalized = { ...user };
        normalized.role = resolveRoleForEmail(normalized.email);
        normalized.status = normalized.status || 'offline';
        return normalized;
    }).sort((a, b) => {
        const order = { initiator: 0, voter: 1, viewer: 2 };
        const roleDelta = (order[a.role] ?? 3) - (order[b.role] ?? 3);
        if (roleDelta !== 0) {
            return roleDelta;
        }
        return (a.displayName || a.email).localeCompare(b.displayName || b.email);
    });

    return [...fixed, ...liveViewers];
}

function createUserElement(user) {
    const div = document.createElement('div');
    div.className = 'user-item';
    div.dataset.userKey = normalizeUserKey(user);

    const isTransferCandidate = isCurrentChair() && !isCurrentChairEmail(user.email);
    if (isTransferCandidate) {
        div.classList.add('transfer-candidate');
        div.addEventListener('click', () => selectChairTarget(user));
    }

    if (selectedChairTargetKey && selectedChairTargetKey === normalizeUserKey(user)) {
        div.classList.add('selected-chair-target');
    }

    const name = document.createElement('span');
    name.className = 'user-email';
    name.textContent = user.displayName || user.email;
    name.title = user.email;

    const meta = document.createElement('div');
    meta.className = 'user-meta';
    const statusDot = document.createElement('span');
    statusDot.className = `user-status ${user.status || 'offline'}`;
    meta.appendChild(statusDot);
    meta.appendChild(document.createTextNode(user.status || 'offline'));

    const role = document.createElement('div');
    role.className = `user-role ${user.role || 'viewer'}`;
    role.textContent = getRoleLabel(user);

    div.appendChild(name);
    div.appendChild(meta);
    div.appendChild(role);

    return div;
}

function getRoleLabel(user) {
    if (resolveRoleForEmail(user.email) === 'initiator') {
        return user.canVote ? 'Chair (Voting)' : 'Chair';
    }

    if ((user.role || 'viewer') === 'voter') {
        return 'Voter';
    }

    return 'Viewer';
}

function selectChairTarget(user) {
    selectedChairTargetKey = normalizeUserKey(user);
    renderChairTransferState();
    updateUsersList();
}

function renderChairTransferState() {
    const transferBtn = document.getElementById('transferChairBtn');
    const label = document.getElementById('selectedUserLabel');
    const controls = document.getElementById('chairTransferControls');

    if (!transferBtn || !label || !controls) {
        return;
    }

    if (!isCurrentChair()) {
        controls.classList.add('hidden');
        transferBtn.disabled = true;
        label.textContent = 'Select a user to transfer Chair';
        return;
    }

    controls.classList.remove('hidden');
    const target = findSidebarUserByKey(selectedChairTargetKey);
    if (!target) {
        transferBtn.disabled = true;
        label.textContent = 'Select a user to transfer Chair';
        return;
    }

    transferBtn.disabled = false;
    label.textContent = `Selected: ${target.displayName || target.email}`;
}

function handleTransferChair() {
    const target = findSidebarUserByKey(selectedChairTargetKey);
    if (!target) {
        setSidebarStatus('Select a user in the sidebar first.', 'error');
        return;
    }

    const typedEmail = window.prompt(`Type ${target.email} to confirm transfer:`);
    if (typedEmail === null) {
        return;
    }

    if (typedEmail.trim().toLowerCase() !== target.email.toLowerCase()) {
        setSidebarStatus('Confirmation email does not match the selected user.', 'error');
        return;
    }

    const confirmed = window.confirm(`Transfer Chair role to ${target.displayName || target.email}?`);
    if (!confirmed) {
        return;
    }

    socket.emit('transfer_chair', {
        targetUserKey: normalizeUserKey(target),
        confirmationEmail: typedEmail.trim()
    });
}

function handleStartVote() {
    const question = document.getElementById('voteQuestion').value.trim();
    if (!question) {
        setSidebarStatus('Please enter a vote question.', 'error');
        return;
    }

    socket.emit('start_vote', question);
    document.getElementById('voteQuestion').value = '';
}

function applyVoteState(voteData) {
    voteInProgress = true;
    userVoted = false;
    voteDuration = voteData.duration;
    isIndefiniteVote = !!voteData.isIndefinite || voteDuration === 0;
    voteStartTime = voteData.startTime || Date.now();
    eligibleVoters = voteData.eligibleVoters || [];
    abstainReasons = voteData.abstainReasons || abstainReasons;

    document.getElementById('voteQuestionDisplay').textContent = voteData.question;
    document.getElementById('activeVoteOverlay').classList.remove('hidden');
    document.getElementById('voteStatus').textContent = '';
    hideAbstainReasonPanel();
    renderAbstainReasonOptions();
    showVotingButtons();

    const endEarlyButton = document.getElementById('endVoteEarlyBtn');
    endEarlyButton.classList.toggle('hidden', !(isIndefiniteVote && isCurrentChair()));

    if (!canCurrentUserVoteInActiveVote()) {
        document.getElementById('votingButtons').classList.add('hidden');
    }

    startVoteTimer();
    if (isIndefiniteVote) {
        setHistoryHint('Vote is open-ended. It will finish when all connected voting members vote, or when the Chair ends it.');
    } else {
        setHistoryHint('A vote is currently active. It will be saved to history when it concludes.');
    }
}

function hideActiveVoteOverlay() {
    document.getElementById('activeVoteOverlay').classList.add('hidden');
    document.getElementById('votingButtons').classList.add('hidden');
    document.getElementById('endVoteEarlyBtn').classList.add('hidden');
    hideAbstainReasonPanel();
    isIndefiniteVote = false;
    clearVoteStatus();
}

function handleCastVote(voteValue) {
    if (!voteInProgress) {
        return;
    }

    if (voteValue === 'Abstain') {
        showAbstainReasonPanel();
        return;
    }

    if (userVoted) {
        const confirmed = window.confirm('You already voted in this round. Replace your existing vote?');
        if (!confirmed) {
            return;
        }
    }

    hideAbstainReasonPanel();
    socket.emit('cast_vote', { value: voteValue });
}

function submitAbstainVote() {
    if (!voteInProgress) {
        return;
    }

    if (userVoted) {
        const confirmed = window.confirm('You already voted in this round. Replace your existing vote with Abstain?');
        if (!confirmed) {
            return;
        }
    }

    const select = document.getElementById('abstainReasonSelect');
    const reason = (select.value || '').trim();
    if (!reason) {
        showVoteStatus('Select an abstention reason before submitting.', 'error');
        return;
    }

    socket.emit('cast_vote', {
        value: 'Abstain',
        reason
    });
}

function handleEndVoteEarly() {
    if (!voteInProgress || !isCurrentChair()) {
        return;
    }

    const confirmed = window.confirm('End this vote now? Connected non-voters will be recorded as Abstain.');
    if (!confirmed) {
        return;
    }

    socket.emit('end_vote_early');
}

function canCurrentUserVoteInActiveVote() {
    if (!currentUser) {
        return false;
    }

    const normalizedCurrent = (currentUser.email || '').toLowerCase();
    const normalizedEligible = new Set((eligibleVoters || []).map((email) => (email || '').toLowerCase()));
    return !!currentUser.canVote && normalizedEligible.has(normalizedCurrent);
}

function showVotingButtons() {
    document.getElementById('votingButtons').classList.remove('hidden');
    enableVotingButtons();
}

function disableVotingButtons() {
    document.querySelectorAll('.btn-vote').forEach((btn) => {
        btn.disabled = true;
    });
}

function enableVotingButtons() {
    document.querySelectorAll('.btn-vote').forEach((btn) => {
        btn.disabled = false;
    });
}

function startVoteTimer() {
    clearVoteTimer();

    if (isIndefiniteVote) {
        document.getElementById('timeRemaining').textContent = 'Open';
        document.getElementById('progressFill').style.width = '100%';
        return;
    }

    const timerInterval = setInterval(() => {
        const elapsed = Date.now() - voteStartTime;
        const remaining = Math.max(0, voteDuration - elapsed);
        const seconds = Math.ceil(remaining / 1000);

        document.getElementById('timeRemaining').textContent = seconds;
        document.getElementById('progressFill').style.width = `${(remaining / voteDuration) * 100}%`;

        if (remaining <= 0) {
            clearInterval(timerInterval);
        }
    }, 250);

    window.voteTimerInterval = timerInterval;
}

function clearVoteTimer() {
    if (window.voteTimerInterval) {
        clearInterval(window.voteTimerInterval);
        window.voteTimerInterval = null;
    }
}

function renderVoteHistory() {
    const historyList = document.getElementById('voteHistoryList');
    historyList.innerHTML = '';

    if (!voteHistory.length) {
        const empty = document.createElement('div');
        empty.className = 'history-empty';
        empty.textContent = 'No voting history yet.';
        historyList.appendChild(empty);
        return;
    }

    voteHistory.forEach((item) => {
        const card = document.createElement('article');
        card.className = 'history-item';

        if (item.type === 'chair_transfer') {
            card.appendChild(buildTransferHistoryItem(item));
            historyList.appendChild(card);
            return;
        }

        card.appendChild(buildVoteHistoryItem(item));
        historyList.appendChild(card);
    });
}

function buildTransferHistoryItem(item) {
    const wrapper = document.createElement('div');

    const title = document.createElement('div');
    title.className = 'history-question';
    title.textContent = 'Chair Transfer';

    const meta = document.createElement('div');
    meta.className = 'history-meta';
    meta.textContent = `Transferred ${new Date(item.transferredAt).toLocaleString()}`;

    const summary = document.createElement('div');
    summary.className = 'history-summary';
    summary.textContent = `${item.from?.displayName || item.from?.email} transferred Chair to ${item.to?.displayName || item.to?.email}`;

    wrapper.appendChild(title);
    wrapper.appendChild(meta);
    wrapper.appendChild(summary);
    return wrapper;
}

function buildVoteHistoryItem(item) {
    const wrapper = document.createElement('div');

    const header = document.createElement('div');
    header.className = 'history-row';

    const left = document.createElement('div');
    const title = document.createElement('div');
    title.className = 'history-question';
    title.textContent = item.question;
    const meta = document.createElement('div');
    meta.className = 'history-meta';
    meta.textContent = item.endedAt ? `Ended ${new Date(item.endedAt).toLocaleString()}` : 'Ended';
    left.appendChild(title);
    left.appendChild(meta);

    const toggleBtn = document.createElement('button');
    toggleBtn.className = 'btn btn-secondary history-toggle';
    const isExpanded = expandedHistoryIds.has(item.id);
    toggleBtn.textContent = isExpanded ? 'Hide Breakdown' : 'View Breakdown';
    toggleBtn.addEventListener('click', () => {
        if (expandedHistoryIds.has(item.id)) {
            expandedHistoryIds.delete(item.id);
        } else {
            expandedHistoryIds.add(item.id);
        }
        renderVoteHistory();
    });

    header.appendChild(left);
    header.appendChild(toggleBtn);

    const summary = document.createElement('div');
    summary.className = 'history-summary';
    summary.textContent = `Yes ${item.summary.Yes} | No ${item.summary.No} | Abstain ${item.summary.Abstain}`;

    wrapper.appendChild(header);
    wrapper.appendChild(summary);

    if (isExpanded) {
        const details = document.createElement('div');
        details.className = 'history-details';
        details.appendChild(buildVoteDetailList(normalizeVoteRecords(item)));
        wrapper.appendChild(details);
    }

    return wrapper;
}

function buildVoteDetailList(voteRecords) {
    const list = document.createElement('div');
    list.className = 'vote-detail-list';

    if (!voteRecords.length) {
        const empty = document.createElement('div');
        empty.className = 'vote-detail-empty';
        empty.textContent = 'No individual votes recorded.';
        list.appendChild(empty);
        return list;
    }

    voteRecords.forEach((record) => {
        const row = document.createElement('div');
        row.className = 'vote-detail-item';
        const reasonSuffix = record.vote === 'Abstain' && record.abstainReason ? ` (${record.abstainReason})` : '';
        row.textContent = `${record.displayName || record.email} voted ${record.vote}${reasonSuffix}`;
        list.appendChild(row);
    });

    return list;
}

function normalizeVoteRecords(resultLike) {
    if (Array.isArray(resultLike)) {
        return resultLike;
    }

    if (resultLike?.voteRecords?.length) {
        return resultLike.voteRecords;
    }

    return [];
}

function resolveRoleForEmail(email) {
    const normalized = (email || '').toLowerCase();
    if (normalized && normalized === currentChairEmail) {
        return 'initiator';
    }

    if (sidebarRoster.some((user) => (user.email || '').toLowerCase() === normalized && user.role === 'voter')) {
        return 'voter';
    }

    return 'viewer';
}

function canCurrentUserVote() {
    if (!currentUser) {
        return false;
    }

    const normalized = currentUser.email.toLowerCase();
    const fromRoster = sidebarRoster.find((user) => (user.email || '').toLowerCase() === normalized);
    return !!fromRoster?.canVote;
}

function isCurrentChair() {
    return currentUser && isCurrentChairEmail(currentUser.email);
}

function isCurrentChairEmail(email) {
    return (email || '').toLowerCase() === currentChairEmail;
}

function normalizeEmail(email) {
    return (email || '').trim().toLowerCase();
}

function normalizeUserKey(user) {
    return normalizeEmail(user?.email) || ((user?.userKey || '').toLowerCase());
}

function findSidebarUserByKey(userKey) {
    if (!userKey) {
        return null;
    }

    return getMergedSidebarUsers().find((user) => normalizeUserKey(user) === userKey) || null;
}

function setSidebarStatus(message, type) {
    const el = document.getElementById('sidebarStatus');
    if (!el) {
        return;
    }

    el.textContent = message || '';
    el.className = `sidebar-status ${type || ''}`.trim();
}

function clearSidebarStatusOnInteraction() {
    const el = document.getElementById('sidebarStatus');
    if (!el || !el.textContent) {
        return;
    }

    el.textContent = '';
    el.className = 'sidebar-status';
}

function setHistoryHint(message) {
    const hint = document.getElementById('historyHint');
    if (hint) {
        hint.textContent = message;
    }
}

function renderAbstainReasonOptions() {
    const select = document.getElementById('abstainReasonSelect');
    if (!select) {
        return;
    }

    select.innerHTML = '';

    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Select reason';
    select.appendChild(placeholder);

    abstainReasons.forEach((reason) => {
        const option = document.createElement('option');
        option.value = reason;
        option.textContent = reason;
        select.appendChild(option);
    });
}

function showAbstainReasonPanel() {
    renderAbstainReasonOptions();
    document.getElementById('abstainReasonPanel').classList.remove('hidden');
}

function hideAbstainReasonPanel() {
    const panel = document.getElementById('abstainReasonPanel');
    if (!panel) {
        return;
    }

    panel.classList.add('hidden');
    const select = document.getElementById('abstainReasonSelect');
    if (select) {
        select.value = '';
    }
}

function showVoteStatus(message, type) {
    const el = document.getElementById('voteStatus');
    el.textContent = message;
    el.className = `vote-status ${type || ''}`.trim();
}

function clearVoteStatus() {
    const el = document.getElementById('voteStatus');
    el.textContent = '';
    el.className = 'vote-status';
}

function setConnectionStatus(message, type) {
    const banner = document.getElementById('connectionStatusBanner');
    if (!banner) {
        return;
    }

    banner.textContent = message || '';
    banner.className = `connection-status-banner ${type || 'info'}`.trim();
    banner.classList.remove('hidden');
}

function clearConnectionStatus() {
    const banner = document.getElementById('connectionStatusBanner');
    if (!banner) {
        return;
    }

    banner.textContent = '';
    banner.className = 'connection-status-banner hidden';
}