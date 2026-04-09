const crypto = require('crypto');
const { parseCookies } = require('./util');

function createAuthApi({
    config,
    appBasePath,
    sessionCookieName,
    sessionCookiePath,
    oauthStateCookieName,
    oauthStateTtlMs,
    authSessions,
    profileCache
}) {
    function createSession(profile) {
        const token = crypto.randomBytes(32).toString('hex');
        const email = (profile.email || '').toLowerCase();
        const microsoftId = profile.microsoftId || profile.id || email;
        const resolvedDisplayName = profile.displayName || email;
        const cachedProfile = {
            email,
            microsoftId,
            displayName: resolvedDisplayName
        };

        profileCache.set(email, cachedProfile);
        if (microsoftId) {
            profileCache.set(microsoftId.toLowerCase(), cachedProfile);
        }

        authSessions.set(token, {
            email,
            microsoftId,
            userKey: microsoftId || email,
            displayName: resolvedDisplayName,
            createdAt: Date.now(),
            expiresAt: Date.now() + config.SESSION_TTL_MS
        });
        return token;
    }

    function createSessionCookie(sessionToken) {
        const maxAgeSeconds = Math.floor(config.SESSION_TTL_MS / 1000);
        return `${sessionCookieName}=${sessionToken}; Path=${sessionCookiePath}; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
    }

    function createOAuthStateCookie(state) {
        const maxAgeSeconds = Math.floor(oauthStateTtlMs / 1000);
        return `${oauthStateCookieName}=${state}; Path=${sessionCookiePath}; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
    }

    function createExpiredOAuthStateCookie() {
        return `${oauthStateCookieName}=; Path=${sessionCookiePath}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
    }

    function createExpiredSessionCookie() {
        return `${sessionCookieName}=; Path=${sessionCookiePath}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
    }

    function handleClearAuth(req, res) {
        res.writeHead(200, {
            'Set-Cookie': createExpiredSessionCookie(),
            'Content-Type': 'application/json'
        });
        res.end(JSON.stringify({ cleared: true }));
    }

    function getSessionTokenFromSocket(socket) {
        const cookieHeader = socket.handshake?.headers?.cookie || '';
        const cookies = parseCookies(cookieHeader);
        return cookies[sessionCookieName] || null;
    }

    function validateToken(token) {
        if (!token) {
            return null;
        }

        const session = authSessions.get(token);
        if (!session) {
            return null;
        }

        if (Date.now() > session.expiresAt) {
            authSessions.delete(token);
            return null;
        }

        return session;
    }

    async function handleOAuthCallback(req, res) {
        const url = new URL(req.url, `https://${req.headers.host}`);
        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        const error = url.searchParams.get('error');
        const errorDescription = url.searchParams.get('error_description');
        const expectedState = parseCookies(req.headers.cookie || '')[oauthStateCookieName];

        if (!state || !expectedState || state !== expectedState) {
            res.writeHead(401, {
                'Set-Cookie': createExpiredOAuthStateCookie(),
                'Content-Type': 'text/html'
            });
            res.end('<h1>Microsoft sign-in failed</h1><p>Invalid OAuth state. Please try signing in again.</p>');
            return;
        }

        if (error) {
            res.writeHead(401, {
                'Set-Cookie': createExpiredOAuthStateCookie(),
                'Content-Type': 'text/html'
            });
            res.end(`<h1>Microsoft sign-in failed</h1><p>${errorDescription || error}</p>`);
            return;
        }

        if (!code) {
            res.writeHead(400);
            res.end('No authorization code');
            return;
        }

        try {
            const profile = await exchangeCodeForUserProfile(code);
            if (!isAllowedDomainUser(profile.email)) {
                res.writeHead(403, { 'Content-Type': 'text/html' });
                res.end(`<h1>Access denied</h1><p>Only @${config.ALLOWED_EMAIL_DOMAIN} accounts can access this site.</p>`);
                return;
            }

            const sessionToken = createSession(profile);
            res.writeHead(302, {
                'Set-Cookie': [createSessionCookie(sessionToken), createExpiredOAuthStateCookie()],
                'Location': `${appBasePath}/`
            });
            res.end();
        } catch (err) {
            console.error('OAuth callback error:', err);
            res.writeHead(500, {
                'Set-Cookie': createExpiredOAuthStateCookie(),
                'Content-Type': 'text/html'
            });
            res.end('<h1>Authentication error</h1><p>Unable to complete Microsoft sign-in.</p>');
        }
    }

    function handleAuthLoginUrl(req, res) {
        try {
            const state = crypto.randomBytes(24).toString('hex');
            const authUrl = buildMicrosoftAuthUrl(state);

            res.writeHead(200, {
                'Set-Cookie': createOAuthStateCookie(state),
                'Content-Type': 'application/json'
            });
            res.end(JSON.stringify({ authUrl }));
        } catch (err) {
            console.error('Auth URL generation error:', err);
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unable to start sign-in flow' }));
        }
    }

    function handleClientConfig(req, res) {
        const payload = {
            appBasePath,
            socketIoPath: `${appBasePath}${config.SOCKET_IO_PATH || '/socket.io'}`,
            authLoginUrlPath: `${appBasePath}/auth/login-url`,
            authClearPath: `${appBasePath}/auth/clear`
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
    }

    async function exchangeCodeForUserProfile(code) {
        if (!config.MICROSOFT_CLIENT_ID || !config.MICROSOFT_CLIENT_SECRET) {
            throw new Error('Microsoft OAuth client credentials are not configured');
        }

        const tokenBody = new URLSearchParams({
            client_id: config.MICROSOFT_CLIENT_ID,
            client_secret: config.MICROSOFT_CLIENT_SECRET,
            code,
            redirect_uri: config.REDIRECT_URI,
            grant_type: 'authorization_code',
            scope: config.OAUTH_SCOPE || 'User.Read'
        });

        const tokenResponse = await fetch(config.TOKEN_ENDPOINT, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: tokenBody
        });

        if (!tokenResponse.ok) {
            const errorText = await tokenResponse.text();
            throw new Error(`Token exchange failed (${tokenResponse.status}): ${errorText}`);
        }

        const tokenData = await tokenResponse.json();
        if (!tokenData.access_token) {
            throw new Error('No access token returned from Microsoft');
        }

        const userResponse = await fetch(config.GRAPH_ME_ENDPOINT, {
            headers: {
                Authorization: `Bearer ${tokenData.access_token}`
            }
        });

        if (!userResponse.ok) {
            const errorText = await userResponse.text();
            throw new Error(`Graph user request failed (${userResponse.status}): ${errorText}`);
        }

        const userData = await userResponse.json();
        const email = (userData.mail || userData.userPrincipalName || '').toLowerCase();

        if (!email) {
            throw new Error('No email found in Microsoft profile');
        }

        return {
            email,
            microsoftId: userData.id || email,
            displayName: userData.displayName || email
        };
    }

    function buildMicrosoftAuthUrl(state) {
        if (!config.MICROSOFT_CLIENT_ID || !config.REDIRECT_URI || !config.AUTHORIZE_ENDPOINT) {
            throw new Error('OAuth authorize settings are incomplete in config.json');
        }

        const authUrl = new URL(config.AUTHORIZE_ENDPOINT);
        authUrl.searchParams.set('client_id', config.MICROSOFT_CLIENT_ID);
        authUrl.searchParams.set('redirect_uri', config.REDIRECT_URI);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('scope', config.OAUTH_SCOPE || 'User.Read');
        authUrl.searchParams.set('state', state);
        return authUrl.toString();
    }

    function isAllowedDomainUser(email) {
        return typeof email === 'string' && email.toLowerCase().endsWith(`@${config.ALLOWED_EMAIL_DOMAIN}`);
    }

    return {
        handleOAuthCallback,
        handleAuthLoginUrl,
        handleClientConfig,
        handleClearAuth,
        getSessionTokenFromSocket,
        validateToken
    };
}

module.exports = {
    createAuthApi
};
