// Chaturbate source plugin for Grayjay
// Live rooms only: home feed, search, channel pages and HLS playback.

const PLATFORM = "Chaturbate";
const BASE = "https://chaturbate.com";
const ROOM_LIST_API = BASE + "/api/ts/roomlist/room-list/";
const VIDEO_CONTEXT_API = BASE + "/api/chatvideocontext/";
const EDGE_HLS_API = BASE + "/get_edge_hls_url_ajax/";

const GENDER_CODES = ["", "f", "m", "c", "t"];
const PAGE_SIZES = [30, 60, 90];

// Paths on chaturbate.com that are not usernames
const RESERVED = new Set([
    "tag", "tags", "female-cams", "male-cams", "couple-cams", "trans-cams",
    "accounts", "auth", "api", "apps", "affiliates", "supporter", "tipping",
    "terms", "privacy", "contest", "security", "law_enforcement", "jobs",
    "followed-cams", "spy-on-cams", "external_link", "photo_videos", "b",
    "p", "in", "emoticons", "help", "contact", "sitemap", "2257"
]);
const REGEX_ROOM = /^https?:\/\/(?:[a-z]{2,3}\.|www\.|m\.)?chaturbate\.com\/([A-Za-z0-9_]+)\/?(?:[?#].*)?$/i;

const HEADERS = {
    "Accept": "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    "Referer": BASE + "/",
    "Origin": BASE
};

let config = {};
let settings = {};

// ---------- lifecycle ----------

source.enable = function (conf, sett) {
    config = conf ?? {};
    settings = sett ?? {};
};

source.getHome = function () {
    return new RoomPager({}, 0);
};

// ---------- search ----------

source.searchSuggestions = function (query) {
    return [];
};

source.getSearchCapabilities = function () {
    return { types: [Type.Feed.Live], sorts: [], filters: [] };
};

source.search = function (query, type, order, filters) {
    return new RoomPager({ keywords: query }, 0);
};

source.searchChannels = function (query) {
    return new RoomChannelPager({ keywords: query }, 0);
};

// ---------- channels ----------

source.isChannelUrl = function (url) {
    return usernameFromUrl(url) !== null;
};

source.getChannel = function (url) {
    const username = usernameFromUrl(url);
    const ctx = getVideoContext(username);
    const displayName = ctx?.broadcaster_username || username;
    return new PlatformChannel({
        id: new PlatformID(PLATFORM, username, config.id),
        name: displayName,
        thumbnail: thumbFor(username),
        banner: thumbFor(username),
        subscribers: toInt(ctx?.num_followers),
        description: ctx?.room_title || "",
        url: roomUrl(username),
        links: {}
    });
};

source.getChannelCapabilities = function () {
    return { types: [Type.Feed.Live], sorts: [] };
};

source.getChannelContents = function (url) {
    const username = usernameFromUrl(url);
    const ctx = getVideoContext(username);
    const items = [];
    if (ctx && ctx.room_status === "public") {
        items.push(videoFromContext(username, ctx));
    }
    return new VideoPager(items, false);
};

// ---------- playback ----------

source.isContentDetailsUrl = function (url) {
    return usernameFromUrl(url) !== null;
};

source.getContentDetails = function (url) {
    const username = usernameFromUrl(url);
    if (!username) throw new ScriptException("Not a Chaturbate room URL");

    const ctx = getVideoContext(username);
    const status = ctx?.room_status ?? "unknown";
    let hls = ctx?.hls_source || "";

    if (!hls) hls = getEdgeHls(username);

    if (!hls) {
        throw new UnavailableException(statusMessage(username, status));
    }

    const hlsSource = new HLSSource({
        name: "Live",
        url: hls,
        duration: 0,
        priority: true
    });

    return new PlatformVideoDetails({
        id: new PlatformID(PLATFORM, username, config.id),
        name: ctx?.room_title || username,
        thumbnails: new Thumbnails([new Thumbnail(thumbFor(username), 0)]),
        author: authorFor(username, ctx?.broadcaster_username),
        datetime: Math.floor(Date.now() / 1000),
        duration: 0,
        viewCount: toInt(ctx?.num_viewers),
        url: roomUrl(username),
        shareUrl: roomUrl(username),
        isLive: true,
        description: ctx?.room_title || "",
        video: new VideoSourceDescriptor([hlsSource]),
        live: hlsSource,
        rating: null,
        subtitles: []
    });
};

// ---------- pagers ----------

class RoomPager extends VideoPager {
    constructor(params, offset) {
        const page = fetchRooms(params, offset);
        super(page.rooms.map(videoFromRoom), page.hasMore, { params, offset, next: page.next });
    }
    nextPage() {
        return new RoomPager(this.context.params, this.context.next);
    }
}

class RoomChannelPager extends ChannelPager {
    constructor(params, offset) {
        const page = fetchRooms(params, offset);
        super(page.rooms.map(channelFromRoom), page.hasMore, { params, offset, next: page.next });
    }
    nextPage() {
        return new RoomChannelPager(this.context.params, this.context.next);
    }
}

// ---------- API helpers ----------

function fetchRooms(params, offset) {
    const limit = PAGE_SIZES[parseInt(settings.pageSize ?? "1")] ?? 60;
    const gender = GENDER_CODES[parseInt(settings.gender ?? "0")] ?? "";

    const q = { limit: limit, offset: offset };
    if (gender) q.genders = gender;
    if (params.keywords) q.keywords = params.keywords;

    const json = getJson(ROOM_LIST_API + "?" + toQuery(q));
    const rooms = (json?.rooms ?? []).filter(r => r && r.username);
    const total = toInt(json?.total_count ?? json?.all_rooms_count);
    const next = offset + rooms.length;
    const hasMore = rooms.length > 0 && (total ? next < total : rooms.length >= limit);
    return { rooms, hasMore, next };
}

function getVideoContext(username) {
    try {
        return getJson(VIDEO_CONTEXT_API + encodeURIComponent(username) + "/");
    } catch (e) {
        log("chatvideocontext failed for " + username + ": " + e);
        return null;
    }
}

// Fallback for when chatvideocontext does not return a stream URL
function getEdgeHls(username) {
    try {
        const body = "room_slug=" + encodeURIComponent(username) + "&bandwidth=high";
        const headers = Object.assign({}, HEADERS, {
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8"
        });
        const resp = http.POST(EDGE_HLS_API, body, headers, false);
        if (!resp.isOk) return "";
        const json = JSON.parse(resp.body);
        return json?.success && json?.url ? json.url : "";
    } catch (e) {
        log("edge hls failed for " + username + ": " + e);
        return "";
    }
}

function getJson(url) {
    const resp = http.GET(url, HEADERS, false);
    if (!resp.isOk) {
        if (resp.code === 403 || resp.code === 451) {
            throw new ScriptException("Chaturbate refused the request (HTTP " + resp.code + "). It may be blocked or need age verification in your region.");
        }
        throw new ScriptException("Chaturbate request failed (HTTP " + resp.code + ")");
    }
    return JSON.parse(resp.body);
}

// ---------- mappers ----------

function videoFromRoom(room) {
    const username = room.username;
    return new PlatformVideo({
        id: new PlatformID(PLATFORM, username, config.id),
        name: room.subject ? stripHtml(room.subject) : username,
        thumbnails: new Thumbnails([new Thumbnail(room.img || thumbFor(username), 0)]),
        author: authorFor(username, room.display_name),
        datetime: room.start_timestamp ? toInt(room.start_timestamp) : Math.floor(Date.now() / 1000),
        duration: 0,
        viewCount: toInt(room.num_users),
        url: roomUrl(username),
        shareUrl: roomUrl(username),
        isLive: true
    });
}

function videoFromContext(username, ctx) {
    return new PlatformVideo({
        id: new PlatformID(PLATFORM, username, config.id),
        name: ctx.room_title ? stripHtml(ctx.room_title) : username,
        thumbnails: new Thumbnails([new Thumbnail(thumbFor(username), 0)]),
        author: authorFor(username, ctx.broadcaster_username),
        datetime: Math.floor(Date.now() / 1000),
        duration: 0,
        viewCount: toInt(ctx.num_viewers),
        url: roomUrl(username),
        shareUrl: roomUrl(username),
        isLive: true
    });
}

function channelFromRoom(room) {
    return new PlatformChannel({
        id: new PlatformID(PLATFORM, room.username, config.id),
        name: room.display_name || room.username,
        thumbnail: room.img || thumbFor(room.username),
        banner: room.img || thumbFor(room.username),
        subscribers: 0,
        description: room.subject ? stripHtml(room.subject) : "",
        url: roomUrl(room.username),
        links: {}
    });
}

function authorFor(username, displayName) {
    return new PlatformAuthorLink(
        new PlatformID(PLATFORM, username, config.id),
        displayName || username,
        roomUrl(username),
        thumbFor(username)
    );
}

// ---------- utils ----------

function usernameFromUrl(url) {
    const m = REGEX_ROOM.exec(url ?? "");
    if (!m) return null;
    const name = m[1].toLowerCase();
    return RESERVED.has(name) ? null : name;
}

function roomUrl(username) {
    return BASE + "/" + username + "/";
}

function thumbFor(username) {
    return "https://thumb.live.mmcdn.com/riw/" + username + ".jpg";
}

function statusMessage(username, status) {
    switch (status) {
        case "offline": return username + " is offline.";
        case "private": return username + " is in a private show.";
        case "hidden": return username + " is in a hidden show.";
        case "away": return username + " is away.";
        case "password protected": return username + "'s room is password protected.";
        default: return "No stream available for " + username + " (status: " + status + ").";
    }
}

function toQuery(obj) {
    return Object.keys(obj)
        .map(k => encodeURIComponent(k) + "=" + encodeURIComponent(obj[k]))
        .join("&");
}

function toInt(v) {
    const n = parseInt(v);
    return isNaN(n) ? 0 : n;
}

function stripHtml(s) {
    return String(s).replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, "\"")
        .replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
}

log("Chaturbate plugin loaded");
