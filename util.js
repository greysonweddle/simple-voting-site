function normalizeBasePath(rawPath) {
    const trimmed = (rawPath || '').trim();
    if (!trimmed || trimmed === '/') {
        return '';
    }

    const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    return withLeadingSlash.replace(/\/+$/, '');
}

function stripBasePath(pathname, basePath) {
    if (!basePath || basePath === '/') {
        return pathname || '/';
    }

    if (!pathname.startsWith(basePath)) {
        return pathname || '/';
    }

    const trimmed = pathname.slice(basePath.length) || '/';
    return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function parseCookies(cookieHeader) {
    const parsed = {};
    if (!cookieHeader) {
        return parsed;
    }

    cookieHeader.split(';').forEach((part) => {
        const [rawName, ...rawValueParts] = part.trim().split('=');
        if (!rawName || rawValueParts.length === 0) {
            return;
        }

        parsed[rawName] = decodeURIComponent(rawValueParts.join('='));
    });

    return parsed;
}

function renderIndexHtml(html, baseHref) {
    return html.replace('__APP_BASE_HREF__', baseHref);
}

module.exports = {
    normalizeBasePath,
    stripBasePath,
    parseCookies,
    renderIndexHtml
};
