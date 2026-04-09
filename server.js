const https = require('https');
const fs = require('fs');
const socketIo = require('socket.io');
const path = require('path');
const {
    normalizeBasePath,
    stripBasePath,
    renderIndexHtml
} = require('./util');
const { createAuthApi } = require('./auth');
const { createVoteApi } = require('./vote');

// server.js

// Configuration
const config = require('./config.json');
const APP_BASE_PATH = normalizeBasePath(config.APP_BASE_PATH || '/');
const SOCKET_IO_PATH = config.SOCKET_IO_PATH || '/socket.io';
const SESSION_COOKIE_NAME = config.SESSION_COOKIE_NAME || 'svs_session';
const SESSION_COOKIE_PATH = config.SESSION_COOKIE_PATH || APP_BASE_PATH;
const OAUTH_STATE_COOKIE_NAME = config.OAUTH_STATE_COOKIE_NAME || 'oauth_state';
const OAUTH_STATE_TTL_MS = Number(config.OAUTH_STATE_TTL_MS) > 0 ? Number(config.OAUTH_STATE_TTL_MS) : 10 * 60 * 1000;
const DEFAULT_CHAIR_EMAIL = (config.VOTE_INITIATOR || '').toLowerCase();
const ABSTAIN_REASONS = Array.isArray(config.ABSTAIN_REASONS) && config.ABSTAIN_REASONS.length
    ? config.ABSTAIN_REASONS
    : ['Conflict of interest', 'Insufficient information', 'Policy or procedural concern', 'Prefer not to disclose'];

// State management
let connectedUsers = new Map();
const userConnections = new Map();
const authSessions = new Map();
const profileCache = new Map();
let currentChairEmail = DEFAULT_CHAIR_EMAIL;
let currentVote = null;
let voteTimer = null;
const voteHistory = [];

const authApi = createAuthApi({
    config,
    appBasePath: APP_BASE_PATH,
    sessionCookieName: SESSION_COOKIE_NAME,
    sessionCookiePath: SESSION_COOKIE_PATH,
    oauthStateCookieName: OAUTH_STATE_COOKIE_NAME,
    oauthStateTtlMs: OAUTH_STATE_TTL_MS,
    authSessions,
    profileCache
});

// HTTPS Server
const options = {
    key: fs.readFileSync('key.pem'),
    cert: fs.readFileSync('cert.pem')
};

const server = https.createServer(options, (req, res) => {
    console.log(req.url)
    const requestUrl = new URL(req.url, `https://${req.headers.host}`);
    const normalizedPath = stripBasePath(requestUrl.pathname, APP_BASE_PATH);
    console.log('Normalized path:', normalizedPath);
    if (requestUrl.pathname === APP_BASE_PATH) {
        res.writeHead(302, { Location: `${APP_BASE_PATH}/` });
        res.end();
        return;
    }
    if (normalizedPath === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            const indexHtml = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
            const baseHref = APP_BASE_PATH ? `${APP_BASE_PATH}/` : '/';
            res.end(renderIndexHtml(indexHtml, baseHref));
        } 
    else if (normalizedPath === '/index.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(fs.readFileSync(path.join(__dirname, 'index.js')));
    } 
    else if (normalizedPath === '/styles.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end(fs.readFileSync(path.join(__dirname, 'styles.css')));
    }
    else if (normalizedPath.startsWith('/auth/callback')) {
        authApi.handleOAuthCallback(req, res);
    } 
    else if (normalizedPath === '/auth/login-url') {
        authApi.handleAuthLoginUrl(req, res);
    }
    else if (normalizedPath === '/auth/clear') {
        authApi.handleClearAuth(req, res);
    }
    else if (normalizedPath === '/client-config') {
        authApi.handleClientConfig(req, res);
    }
    else {
        res.writeHead(404);
        res.end('Not Found');
    }
});

const io = socketIo(server, {
    path: SOCKET_IO_PATH,
    cors: {
        origin: true,
        credentials: true
    }
});

const voteApi = createVoteApi({
    config,
    io,
    connectedUsers,
    userConnections,
    voteHistory,
    profileCache,
    getCurrentChairEmail: () => currentChairEmail,
    setCurrentChairEmail: (value) => {
        currentChairEmail = value;
    },
    getCurrentVote: () => currentVote,
    setCurrentVote: (value) => {
        currentVote = value;
    },
    getVoteTimer: () => voteTimer,
    setVoteTimer: (value) => {
        voteTimer = value;
    },
    clearVoteTimer: () => {
        if (voteTimer) {
            clearTimeout(voteTimer);
        }
    }
});

// Socket.io Events
io.on('connection', (socket) => {
    console.log('New connection:', socket.id);

    socket.on('authenticate', () => {
        const sessionToken = authApi.getSessionTokenFromSocket(socket);
        const session = authApi.validateToken(sessionToken);

        if (!session || !voteApi.isAllowedDomainUser(session.email)) {
            socket.emit('auth_failed', 'Unauthorized');
            return;
        }

        const existingUser = connectedUsers.get(socket.id);
        if (existingUser && existingUser.userKey !== session.userKey) {
            voteApi.removeSocketFromUser(existingUser.userKey, socket.id);
        }

        const role = voteApi.getUserRole(session.email);
        const user = {
            id: socket.id,
            email: session.email,
            microsoftId: session.microsoftId,
            userKey: session.userKey,
            displayName: voteApi.getDisplayNameForEmail(session.email, role),
            status: 'online',
            role,
            canVote: voteApi.canUserVote(session.email)
        };
        connectedUsers.set(socket.id, user);
        voteApi.addSocketToUser(user, socket.id);

        voteApi.emitUsersUpdated();
        socket.emit('auth_success', {
            user,
            currentVote: voteApi.getCurrentVoteSnapshot(),
            voteHistory: [...voteHistory],
            roster: voteApi.getSidebarRoster(),
            currentChairEmail,
            abstainReasons: ABSTAIN_REASONS
        });
    });

    socket.on('transfer_chair', (payload) => {
        voteApi.handleTransferChair(socket, payload);
    });

    socket.on('start_vote', (question) => {
        voteApi.handleStartVote(socket, question);
    });

    socket.on('cast_vote', (votePayload) => {
        voteApi.handleCastVote(socket, votePayload);
    });

    socket.on('end_vote_early', () => {
        voteApi.handleEndVoteEarly(socket);
    });

    socket.on('disconnect', () => {
        voteApi.handleDisconnect(socket);
    });
});

setInterval(() => {
    const now = Date.now();
    authSessions.forEach((session, token) => {
        if (session.expiresAt <= now) {
            authSessions.delete(token);
        }
    });
}, 60 * 1000);

server.listen(config.SERVER_PORT || 3024, () => {
    console.log(`Server running on https://localhost:${config.SERVER_PORT || 3024}`);
});