import {useSettingStore} from "@/store/setting.js";

// SECURITY FIX (2026-12-29): attachment/background URLs are no longer
// anonymously downloadable. <img> and <a download> tags cannot send an
// Authorization header, so the logged-in session JWT is appended as
// ?token= (the same JWT the API already uses, and the same pattern the
// codebase already uses for Telegram links). Public background images
// ignore the token server-side; attachment URLs require it.
export function withAuthToken(url) {
    const token = localStorage.getItem('token');
    if (!token || !url || url.startsWith('data:')) {
        return url;
    }
    const sep = url.includes('?') ? '&' : '?';
    return url + sep + 'token=' + encodeURIComponent(token);
}

// Append ?token= to every attachments/ URL inside an email HTML body
// (inline cid images rendered via {{domain}}), so they keep rendering
// after /attachments/* became authenticated.
export function appendTokenToAttachmentUrls(html) {
    const token = localStorage.getItem('token');
    if (!token || !html) {
        return html;
    }
    return html.replace(/(attachments\/[0-9a-f]{32}\.[A-Za-z0-9]{1,10})(?![?&\w])/g,
        '$1?token=' + encodeURIComponent(token));
}

export function cvtR2Url(key) {

    if (!key) {
        return + 'https://' + ''
    }

    if (key.startsWith('https://')) {
        return withAuthToken(key)
    }

    const { settings } = useSettingStore();

    let domain = settings.r2Domain

    if (!domain) {
        return withAuthToken(key);
    }

    if (!domain.startsWith('http')) {
        return withAuthToken('https://' + domain + '/' + key)
    }

    if (domain.endsWith("/")) {
        domain = domain.slice(0, -1);
    }
    return withAuthToken(domain + '/' + key)
}

export function toOssDomain(domain) {

    if (!domain) {
        return ''
    }

    if (!domain.startsWith('http')) {
        return 'https://' + domain
    }

    if (domain.endsWith("/")) {
        domain = domain.slice(0, -1);
    }

    return domain
}
