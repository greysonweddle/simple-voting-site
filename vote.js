const crypto = require('crypto');

function createVoteApi({
    config,
    io,
    connectedUsers,
    userConnections,
    voteHistory,
    profileCache,
    getCurrentChairEmail,
    setCurrentChairEmail,
    getCurrentVote,
    setCurrentVote,
    getVoteTimer,
    setVoteTimer,
    clearVoteTimer,
    getDisplayNameForEmail: getDisplayNameForEmailFromAuth
}) {
    function getUserRole(email) {
        if (email && email.toLowerCase() === getCurrentChairEmail().toLowerCase()) {
            return 'initiator';
        }

        if (isVotingMember(email)) {
            return 'voter';
        }

        return 'viewer';
    }

    function canUserVote(email) {
        return isVotingMember(email);
    }

    function isVotingMember(email) {
        const normalizedEmail = (email || '').toLowerCase();
        return config.VOTING_USERS.some((member) => member.toLowerCase() === normalizedEmail);
    }

    function isAllowedDomainUser(email) {
        return typeof email === 'string' && email.toLowerCase().endsWith(`@${config.ALLOWED_EMAIL_DOMAIN}`);
    }

    function addSocketToUser(user, socketId) {
        const existing = userConnections.get(user.userKey);
        if (existing) {
            existing.socketIds.add(socketId);
            return;
        }

        userConnections.set(user.userKey, {
            user: {
                id: user.userKey,
                userKey: user.userKey,
                displayName: user.displayName,
                email: user.email,
                status: 'online',
                role: user.role,
                canVote: user.canVote
            },
            socketIds: new Set([socketId])
        });
    }

    function removeSocketFromUser(userKey, socketId) {
        const existing = userConnections.get(userKey);
        if (!existing) {
            return;
        }

        existing.socketIds.delete(socketId);
        if (existing.socketIds.size === 0) {
            userConnections.delete(userKey);
        }
    }

    function emitUsersUpdated() {
        const uniqueUsers = Array.from(userConnections.values()).map((entry) => entry.user);
        io.emit('users_updated', uniqueUsers);
    }

    function refreshAllUserRoles() {
        connectedUsers.forEach((user, socketId) => {
            const updatedUser = {
                ...user,
                role: getUserRole(user.email),
                canVote: canUserVote(user.email)
            };
            updatedUser.displayName = getDisplayNameForEmail(updatedUser.email, updatedUser.role);

            connectedUsers.set(socketId, updatedUser);

            const existing = userConnections.get(user.userKey);
            if (existing) {
                existing.user = {
                    ...existing.user,
                    role: updatedUser.role,
                    canVote: updatedUser.canVote,
                    displayName: updatedUser.displayName,
                    status: 'online'
                };
            }
        });

        emitUsersUpdated();
    }

    function getSidebarRoster() {
        const chair = buildRosterUser(getCurrentChairEmail(), 'initiator');
        const votingMembers = config.VOTING_USERS
            .filter((email) => email.toLowerCase() !== getCurrentChairEmail().toLowerCase())
            .map((email) => buildRosterUser(email, 'voter'));

        return [chair, ...votingMembers].filter(Boolean);
    }

    function buildRosterUser(email, role) {
        if (!email) {
            return null;
        }

        const userKey = email.toLowerCase();
        const connectedUser = Array.from(userConnections.values()).find((entry) => entry.user.email === userKey)?.user;
        const cachedProfile = profileCache.get(userKey);
        const canVote = isVotingMember(email);

        return {
            id: userKey,
            userKey,
            email: userKey,
            displayName: resolveDisplayName(email, connectedUser?.displayName || cachedProfile?.displayName, role),
            status: connectedUser ? 'online' : 'offline',
            role,
            canVote,
            isChair: userKey === getCurrentChairEmail().toLowerCase()
        };
    }

    function getDisplayNameForEmail(email, role) {
        const normalizedEmail = (email || '').toLowerCase();
        return resolveDisplayName(normalizedEmail, profileCache.get(normalizedEmail)?.displayName, role);
    }

    function resolveDisplayName(email, oauthOrCachedName, role) {
        const configuredName = getConfiguredDisplayName(email);
        if (configuredName) {
            return configuredName;
        }

        const oauthName = (oauthOrCachedName || '').trim();
        if (oauthName) {
            return oauthName;
        }

        return roleLabel(role);
    }

    function getConfiguredDisplayName(email) {
        const normalizedEmail = (email || '').toLowerCase();
        const configuredName = config.DISPLAY_NAME_BY_EMAIL?.[normalizedEmail];
        return typeof configuredName === 'string' && configuredName.trim() ? configuredName.trim() : null;
    }

    function roleLabel(role) {
        if (role === 'initiator') {
            return 'Chair';
        }

        if (role === 'voter') {
            return 'Voting Member';
        }

        return 'Viewer';
    }

    function findRosterTarget(targetUserKey) {
        const normalizedKey = (targetUserKey || '').trim().toLowerCase();
        if (!normalizedKey) {
            return null;
        }

        const rosterEntries = getSidebarRoster();
        const rosterMatch = rosterEntries.find((entry) => entry.userKey === normalizedKey);
        if (rosterMatch) {
            return rosterMatch;
        }

        const liveMatch = Array.from(userConnections.values()).map((entry) => entry.user).find((entry) => entry.userKey === normalizedKey || entry.email === normalizedKey);
        return liveMatch || null;
    }

    function handleTransferChair(socket, payload) {
        const { targetUserKey, confirmationEmail } = payload || {};
        const user = connectedUsers.get(socket.id);

        if (!user || user.email !== getCurrentChairEmail()) {
            socket.emit('error', 'Only the current Chair can transfer the Chair role');
            return;
        }

        const target = findRosterTarget(targetUserKey);
        if (!target) {
            socket.emit('error', 'Selected user is not available for chair transfer');
            return;
        }

        const normalizedConfirmation = (confirmationEmail || '').trim().toLowerCase();
        if (normalizedConfirmation !== target.email.toLowerCase()) {
            socket.emit('error', 'Confirmation email does not match the selected user');
            return;
        }

        if (target.email.toLowerCase() === getCurrentChairEmail().toLowerCase()) {
            socket.emit('error', 'That user is already the Chair');
            return;
        }

        const previousChair = getCurrentChairEmail();
        setCurrentChairEmail(target.email.toLowerCase());

        voteHistory.unshift({
            id: crypto.randomUUID(),
            type: 'chair_transfer',
            transferredAt: Date.now(),
            from: {
                email: previousChair,
                displayName: getDisplayNameForEmail(previousChair, 'initiator')
            },
            to: {
                email: getCurrentChairEmail(),
                displayName: target.displayName || getDisplayNameForEmail(getCurrentChairEmail(), 'initiator')
            }
        });

        refreshAllUserRoles();
        io.emit('chair_transferred', {
            currentChairEmail: getCurrentChairEmail(),
            roster: getSidebarRoster(),
            transfer: voteHistory[0]
        });
        io.emit('vote_history_updated', [...voteHistory]);
        socket.emit('chair_transfer_success', { currentChairEmail: getCurrentChairEmail() });
    }

    function handleStartVote(socket, question) {
        const user = connectedUsers.get(socket.id);

        if (!user || user.email !== getCurrentChairEmail()) {
            socket.emit('error', 'Not authorized to start votes');
            return;
        }

        if (getCurrentVote()) {
            socket.emit('error', 'Vote already in progress');
            return;
        }

        const vote = {
            question,
            votes: new Map(),
            startTime: Date.now(),
            timeRemaining: config.VOTE_DURATION,
            duration: Number(config.VOTE_DURATION) >= 0 ? Number(config.VOTE_DURATION) : 0
        };

        config.VOTING_USERS.forEach((email) => {
            vote.votes.set(email.toLowerCase(), null);
        });

        setCurrentVote(vote);

        io.emit('vote_started', {
            question,
            duration: vote.duration,
            eligibleVoters: config.VOTING_USERS,
            isIndefinite: vote.duration === 0,
            abstainReasons: config.ABSTAIN_REASONS
        });

        if (vote.duration > 0) {
            setVoteTimer(setTimeout(endVote, vote.duration));
        } else {
            setVoteTimer(null);
        }
    }

    function handleCastVote(socket, votePayload) {
        const user = connectedUsers.get(socket.id);

        if (!user) {
            socket.emit('error', 'Please authenticate first');
            return;
        }

        if (!getCurrentVote()) {
            socket.emit('error', 'No active vote');
            return;
        }

        if (!canUserVote(user.email)) {
            socket.emit('error', 'Not authorized to vote');
            return;
        }

        const normalizedVotePayload = typeof votePayload === 'string'
            ? { value: votePayload }
            : (votePayload || {});
        const voteValue = normalizedVotePayload.value;
        const abstainReason = (normalizedVotePayload.reason || '').trim();

        if (!['Yes', 'No', 'Abstain'].includes(voteValue)) {
            socket.emit('error', 'Invalid vote value');
            return;
        }

        if (voteValue === 'Abstain' && !config.ABSTAIN_REASONS.includes(abstainReason)) {
            socket.emit('error', 'A valid abstention reason is required');
            return;
        }

        const currentVote = getCurrentVote();
        const voterEmail = (user.email || '').toLowerCase();
        if (!currentVote.votes.has(voterEmail)) {
            socket.emit('error', 'Not authorized to vote in this session');
            return;
        }

        const previousVoteRecord = currentVote.votes.get(voterEmail);
        const isRecast = !!previousVoteRecord;

        currentVote.votes.set(voterEmail, {
            userKey: user.userKey,
            email: user.email,
            microsoftId: user.microsoftId,
            displayName: getDisplayNameForEmail(user.email, user.role),
            vote: voteValue,
            abstainReason: voteValue === 'Abstain' ? abstainReason : null
        });
        socket.emit('vote_recorded', {
            vote: voteValue,
            isRecast,
            previousVote: previousVoteRecord?.vote || null
        });

        if (haveAllConnectedVotingMembersVoted()) {
            finalizeVote({ forceConnectedAbstain: true });
        } else if (haveAllVotingMembersVoted()) {
            finalizeVote({ forceConnectedAbstain: true });
        }
    }

    function handleEndVoteEarly(socket) {
        const user = connectedUsers.get(socket.id);

        if (!user || user.email !== getCurrentChairEmail()) {
            socket.emit('error', 'Only the current Chair can end the vote early');
            return;
        }

        if (!getCurrentVote()) {
            socket.emit('error', 'No active vote');
            return;
        }

        finalizeVote({ forceConnectedAbstain: true });
    }

    function handleDisconnect(socket) {
        const user = connectedUsers.get(socket.id);
        if (user) {
            removeSocketFromUser(user.userKey, socket.id);
        }

        connectedUsers.delete(socket.id);
        emitUsersUpdated();

        if (getCurrentVote() && haveAllConnectedVotingMembersVoted()) {
            finalizeVote({ forceConnectedAbstain: true });
        }
    }

    function endVote() {
        finalizeVote({ forceConnectedAbstain: true });
    }

    function finalizeVote({ forceConnectedAbstain }) {
        if (!getCurrentVote()) return;

        if (forceConnectedAbstain) {
            recordConnectedNonVoterAbstentions();
        }

        if (getVoteTimer()) {
            clearVoteTimer();
            setVoteTimer(null);
        }

        const currentVote = getCurrentVote();
        const results = {
            id: crypto.randomUUID(),
            question: currentVote.question,
            startedAt: currentVote.startTime,
            endedAt: Date.now(),
            duration: currentVote.duration,
            eligibleVoters: config.VOTING_USERS,
            voteRecords: Array.from(currentVote.votes.values()).filter(Boolean),
            summary: {
                Yes: 0,
                No: 0,
                Abstain: 0
            }
        };

        currentVote.votes.forEach((voteRecord) => {
            if (voteRecord && voteRecord.vote) {
                results.summary[voteRecord.vote]++;
            }
        });

        voteHistory.unshift(results);
        io.emit('vote_ended', results);
        io.emit('vote_history_updated', [...voteHistory]);
        setCurrentVote(null);
    }

    function haveAllVotingMembersVoted() {
        if (!getCurrentVote()) {
            return false;
        }

        return config.VOTING_USERS.every((email) => {
            return getCurrentVote().votes.get(email.toLowerCase()) !== null;
        });
    }

    function recordConnectedNonVoterAbstentions() {
        if (!getCurrentVote()) {
            return;
        }

        config.VOTING_USERS.forEach((email) => {
            const normalizedEmail = email.toLowerCase();
            const alreadyVoted = getCurrentVote().votes.get(normalizedEmail);

            if (alreadyVoted) {
                return;
            }

            if (!isVotingMemberConnected(normalizedEmail)) {
                return;
            }

            getCurrentVote().votes.set(normalizedEmail, {
                userKey: normalizedEmail,
                email: normalizedEmail,
                microsoftId: null,
                displayName: getDisplayNameForEmail(normalizedEmail, 'voter'),
                vote: 'Abstain',
                abstainReason: 'No vote submitted while connected'
            });
        });
    }

    function haveAllConnectedVotingMembersVoted() {
        if (!getCurrentVote()) {
            return false;
        }

        const connectedVotingEmails = getConnectedVotingMemberEmails();
        if (connectedVotingEmails.length === 0) {
            return false;
        }

        return connectedVotingEmails.every((email) => getCurrentVote().votes.get(email) !== null);
    }

    function getConnectedVotingMemberEmails() {
        const connectedEmails = new Set();

        Array.from(userConnections.values()).forEach((entry) => {
            const email = (entry.user?.email || '').toLowerCase();
            if (isVotingMember(email)) {
                connectedEmails.add(email);
            }
        });

        return Array.from(connectedEmails);
    }

    function isVotingMemberConnected(normalizedEmail) {
        return Array.from(userConnections.values()).some((entry) => {
            return (entry.user?.email || '').toLowerCase() === normalizedEmail;
        });
    }

    function getCurrentVoteSnapshot() {
        if (!getCurrentVote()) {
            return null;
        }

        return {
            question: getCurrentVote().question,
            duration: getCurrentVote().duration,
            startTime: getCurrentVote().startTime,
            eligibleVoters: config.VOTING_USERS,
            voteRecords: Array.from(getCurrentVote().votes.values()).filter(Boolean),
            isIndefinite: getCurrentVote().duration === 0,
            abstainReasons: config.ABSTAIN_REASONS
        };
    }

    return {
        getUserRole,
        canUserVote,
        isVotingMember,
        isAllowedDomainUser,
        addSocketToUser,
        removeSocketFromUser,
        emitUsersUpdated,
        refreshAllUserRoles,
        getSidebarRoster,
        getDisplayNameForEmail,
        findRosterTarget,
        handleTransferChair,
        handleStartVote,
        handleCastVote,
        handleEndVoteEarly,
        handleDisconnect,
        getCurrentVoteSnapshot
    };
}

module.exports = {
    createVoteApi
};
