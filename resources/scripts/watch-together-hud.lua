-- Watch Together In-MPV Companion HUD & Voice Hotkeys
-- Bundled Lua script loaded via --script=... when Watch Together launches mpv.
-- Lua 5.1 / LuaJIT compatible (zero external dependencies).

local mp = require("mp")
local utils = require("mp.utils")

local ACTION_MSG = "wt-hud-action"
local STATE_MSG = "wt-hud-state"
local TOAST_MSG = "wt-hud-toast"
local REACTION_MSG = "wt-hud-reaction"
local CHAT_MSG = "wt-hud-chat"

local RES_Y = 720
local RIGHT_MARGIN = 18
local TOP_MARGIN = 16
local MAX_REACTIONS = 4
local MAX_CHATS = 3
local STACK_GAP = 6
local REACTION_DRIFT_PX = 12
local CHAT_MAX_TEXT_W = 460
local CHAT_INPUT_W = 340
local CHAT_INPUT_MAX_CHARS = 500
local CHAT_KEY_LABEL = mp.get_property("platform") == "darwin" and "Option+C" or "Alt+C"
-- Icons are drawn in a 64-unit box with {\p2} (half scale) => 32 virtual px at 100% scale.
local ICON_BOX = 32
local INLINE_ICON_SCALE = 1.08
local INLINE_ICON_PBO = 10
-- Invisible move points widen the inline glyph box (-4..68) so libass keeps normal spacing
-- around it; libass sizes inline drawings by their bounding box.
local INLINE_ICON_PAD = " m -4 0 m 68 64"

-- Colors in ASS BBGGRR format matching Watch Together's OLED + mint theme
local COL_BG = "&H141414&"
local COL_BORDER_IDLE = "&H2C2C2C&"
local COL_BORDER_MUTED = "&H3E458C&"
local COL_MINT = "&H97DC3D&"
local COL_CORAL = "&H5A68F2&"
local COL_AMBER = "&H44B5F2&"
local COL_WHITE = "&HF5F5F5&"
local COL_GRAY = "&HA8A8A8&"
local COL_DIM = "&H707070&"

-- Crisp vector reaction icons. libass (mpv's OSD renderer) cannot draw color emoji fonts
-- (CBDT Noto Color Emoji on Linux, COLR Segoe UI Emoji on Windows) and shows tofu boxes, so
-- every emoji on the HUD is drawn with ASS shapes instead. Inner cut-outs (eyes, mouth) use
-- reversed winding so they read as holes. `layers` stack for big reaction icons; `glyph` is the
-- single-color variant that flows inline with chat text.
local ICON_COL_Y = "&H2CC8FF&"
local ICON_COL_TEAR = "&HF2B45A&"
local ICON_COL_RED = "&H5A50F2&"
local ICON_COL_SHINE = "&HC8C8FF&"
local ICON_COL_HB = "&H3C9CE8&"
local ICON_COL_HF = "&H52BEFF&"
local ICON_COL_MINT = "&H97DC3D&"
local ICON_COL_FO = "&H2A6BFF&"
local ICON_COL_FI = "&H3CD2FF&"

local ICONS = {
    laugh = {
        layers = {
            { col = ICON_COL_Y, path = "m 5 32 b 5 17 17 5 32 5 47 5 59 17 59 32 59 47 47 59 32 59 17 59 5 47 5 32 m 17 29 b 18 24 24 24 25 29 l 28 28 b 27 19 15 19 14 28 m 50 28 b 49 19 37 19 36 28 l 39 29 b 40 24 46 24 47 29 m 15 36 b 15 47 23 54 32 54 41 54 49 47 49 36 l 15 36" },
            { col = ICON_COL_TEAR, path = "m 9 30 b 13 36 15 40 15 43 15 46 12 48 9 48 6 48 3 46 3 43 3 40 5 36 9 30 m 55 30 b 59 36 61 40 61 43 61 46 58 48 55 48 52 48 49 46 49 43 49 40 51 36 55 30" },
        },
        glyph = { col = ICON_COL_Y, path = "m 5 32 b 5 17 17 5 32 5 47 5 59 17 59 32 59 47 47 59 32 59 17 59 5 47 5 32 m 17 29 b 18 24 24 24 25 29 l 28 28 b 27 19 15 19 14 28 m 50 28 b 49 19 37 19 36 28 l 39 29 b 40 24 46 24 47 29 m 15 36 b 15 47 23 54 32 54 41 54 49 47 49 36 l 15 36" },
    },
    heart = {
        layers = {
            { col = ICON_COL_RED, path = "m 32 57 b 12 43 4 31 4 21 4 11 11 5 19 5 25 5 30 9 32 14 34 9 39 5 45 5 53 5 60 11 60 21 60 31 52 43 32 57" },
            { col = ICON_COL_SHINE, path = "m 12 22 b 11 20 12 17 15 15 17 13 20 13 22 14 23 16 22 19 19 21 17 23 14 23 12 22" },
        },
        glyph = { col = ICON_COL_RED, path = "m 32 57 b 12 43 4 31 4 21 4 11 11 5 19 5 25 5 30 9 32 14 34 9 39 5 45 5 53 5 60 11 60 21 60 31 52 43 32 57" },
    },
    wow = {
        layers = {
            { col = ICON_COL_Y, path = "m 5 32 b 5 17 17 5 32 5 47 5 59 17 59 32 59 47 47 59 32 59 17 59 5 47 5 32 m 18 25 b 18 28 20 31 22 31 24 31 26 28 26 25 26 22 24 19 22 19 20 19 18 22 18 25 m 38 25 b 38 28 40 31 42 31 44 31 46 28 46 25 46 22 44 19 42 19 40 19 38 22 38 25 m 25 44 b 25 49 28 53 32 53 36 53 39 49 39 44 39 39 36 35 32 35 28 35 25 39 25 44" },
        },
        glyph = { col = ICON_COL_Y, path = "m 5 32 b 5 17 17 5 32 5 47 5 59 17 59 32 59 47 47 59 32 59 17 59 5 47 5 32 m 18 25 b 18 28 20 31 22 31 24 31 26 28 26 25 26 22 24 19 22 19 20 19 18 22 18 25 m 38 25 b 38 28 40 31 42 31 44 31 46 28 46 25 46 22 44 19 42 19 40 19 38 22 38 25 m 25 44 b 25 49 28 53 32 53 36 53 39 49 39 44 39 39 36 35 32 35 28 35 25 39 25 44" },
    },
    clap = {
        layers = {
            { col = ICON_COL_HB, path = "m 19 22 l 19 22 b 24 20 30 23 31 28 l 36 42 b 37 47 35 52 29 54 l 29 54 b 24 56 18 53 17 48 l 12 34 b 11 29 13 24 19 22" },
            { col = ICON_COL_HF, path = "m 45 21 l 45 21 b 50 22 53 28 52 33 l 48 46 b 46 52 41 55 35 53 l 35 53 b 30 52 27 46 28 41 l 32 28 b 34 22 39 19 45 21" },
            { col = ICON_COL_Y, path = "m 13 5 l 13 5 b 14 5 15 5 16 6 l 19 10 b 20 11 19 12 19 13 l 19 13 b 18 13 17 13 16 12 l 13 8 b 12 7 13 6 13 5 m 32 2 l 32 2 b 33 2 34 2 34 3 l 34 9 b 34 10 33 11 32 11 l 32 11 b 31 11 30 10 30 9 l 30 3 b 30 2 31 2 32 2 m 51 5 l 51 5 b 51 6 52 7 51 8 l 48 12 b 47 13 46 13 45 13 l 45 13 b 45 12 44 11 45 10 l 48 6 b 49 5 50 5 51 5" },
        },
        glyph = { col = ICON_COL_HF, path = "m 19 22 l 19 22 b 24 20 30 23 31 28 l 36 42 b 37 47 35 52 29 54 l 29 54 b 24 56 18 53 17 48 l 12 34 b 11 29 13 24 19 22 m 45 18 b 39 16 33 20 31 26 l 27 42 b 25 48 28 54 35 56 l 35 56 b 41 58 47 54 49 48 l 53 32 b 55 26 52 20 45 18 l 45 18 m 45 21 l 45 21 b 50 22 53 28 52 33 l 48 46 b 46 52 41 55 35 53 l 35 53 b 30 52 27 46 28 41 l 32 28 b 34 22 39 19 45 21 m 13 5 l 13 5 b 14 5 15 5 16 6 l 19 10 b 20 11 19 12 19 13 l 19 13 b 18 13 17 13 16 12 l 13 8 b 12 7 13 6 13 5 m 32 2 l 32 2 b 33 2 34 2 34 3 l 34 9 b 34 10 33 11 32 11 l 32 11 b 31 11 30 10 30 9 l 30 3 b 30 2 31 2 32 2 m 51 5 l 51 5 b 51 6 52 7 51 8 l 48 12 b 47 13 46 13 45 13 l 45 13 b 45 12 44 11 45 10 l 48 6 b 49 5 50 5 51 5" },
    },
    fire = {
        layers = {
            { col = ICON_COL_FO, path = "m 32 60 b 18 60 10 50 10 39 10 27 19 19 24 6 30 13 34 18 35 26 38 21 40 17 44 14 50 22 54 30 54 40 54 52 45 60 32 60" },
            { col = ICON_COL_FI, path = "m 32 57 b 25 57 20 52 20 45 20 38 26 33 29 27 31 32 35 35 38 31 42 37 44 41 44 46 44 53 39 57 32 57" },
        },
        glyph = { col = ICON_COL_FO, path = "m 32 60 b 18 60 10 50 10 39 10 27 19 19 24 6 30 13 34 18 35 26 38 21 40 17 44 14 50 22 54 30 54 40 54 52 45 60 32 60" },
    },
    sparkle = {
        layers = {
            { col = ICON_COL_MINT, path = "m 28 6 b 30 22 36 28 52 30 36 32 30 38 28 54 26 38 20 32 4 30 20 28 26 22 28 6 m 52 5 b 53 11 55 13 61 14 55 15 53 17 52 23 51 17 49 15 43 14 49 13 51 11 52 5" },
        },
        glyph = { col = ICON_COL_MINT, path = "m 28 6 b 30 22 36 28 52 30 36 32 30 38 28 54 26 38 20 32 4 30 20 28 26 22 28 6 m 52 5 b 53 11 55 13 61 14 55 15 53 17 52 23 51 17 49 15 43 14 49 13 51 11 52 5" },
    },
}

local overlay = mp.create_osd_overlay("ass-events")
overlay.res_y = RES_Y
overlay.res_x = 1280

local voice_state = {
    active = false,
    muted = false,
    selfSpeaking = false,
    pttActive = false,
    partnerName = nil,
    partnerConnected = false,
    partnerMuted = false,
    partnerSpeaking = false,
    partnerCount = 0,
    voiceVolumePct = 100,
    duckingActive = false,
}

local active_toast = nil
local reactions = {}
local chats = {}
local chat_input = nil -- text being typed in the in-player chat box, nil when closed
local anim_timer = nil

local function clamp(val, min_v, max_v)
    if val < min_v then return min_v end
    if val > max_v then return max_v end
    return val
end

local function round_int(val)
    return math.floor(val + 0.5)
end

local function alpha_hex(opacity)
    -- ASS alpha: 00 = opaque, FF = fully transparent
    local a = round_int((1 - clamp(opacity, 0, 1)) * 255)
    return string.format("&H%02X&", a)
end

-- Strip U+FE0F variation selector (EF B8 8F) to prevent stray boxes in some libass font fallbacks
local function strip_variation_selectors(text)
    return (text:gsub("\239\184\143", ""))
end

-- Remove everything libass would draw as a tofu box: 4-byte UTF-8 sequences (SMP emoji such as
-- 😂 🔥 👏, flags, skin tones), variation selectors VS15/VS16, ZWJ and the keycap combiner.
-- Electron already converts known emoji into vector icon segments; this is the safety net.
local function strip_unrenderable(text)
    if type(text) ~= "string" then return "" end
    local s = text:gsub("[\240-\244][\128-\191][\128-\191][\128-\191]", "")
    s = s:gsub("\239\184[\142\143]", "")
    s = s:gsub("\226\128\141", "")
    s = s:gsub("\226\131\163", "")
    s = s:gsub("  +", " ")
    return s
end

-- Legacy payloads without an `icon` id: map the preset emoji bytes to their vector icon.
local EMOJI_ICON_IDS = {
    ["\240\159\152\130"] = "laugh", -- 😂
    ["\226\157\164"] = "heart",      -- ❤
    ["\240\159\152\174"] = "wow",   -- 😮
    ["\240\159\145\143"] = "clap",  -- 👏
    ["\240\159\148\165"] = "fire",  -- 🔥
}

local function icon_for_emoji(emoji)
    if type(emoji) ~= "string" then return "sparkle" end
    local base = strip_variation_selectors(emoji):gsub("\240\159\143[\187-\191]", "")
    return EMOJI_ICON_IDS[base] or "sparkle"
end

-- Escape dynamic text safely for ASS dialogue events
local function ass_escape(raw)
    if type(raw) ~= "string" then return "" end
    local s = strip_unrenderable(raw)
    s = s:gsub("[\r\n\t]+", " ")
    -- Break ASS escape sequences (\N, \n, \h) using zero-width space
    s = s:gsub("\\", "\\\226\128\139")
    s = s:gsub("{", "\\{")
    s = s:gsub("}", "\\}")
    return s
end

-- Estimate rendered width in virtual 720p pixels for a UTF-8 string (Lua 5.1 safe).
-- Tuned to proportional sans-serif glyph metrics in libass so pill boxes hug text tightly
-- without empty dead space on the left.
local function estimate_text_width(text, font_size)
    if type(text) ~= "string" or #text == 0 then return 0 end
    local clean = strip_variation_selectors(text)
    local width = 0
    local i = 1
    local len = #clean
    while i <= len do
        local b = string.byte(clean, i)
        if b < 128 then
            local ch = string.sub(clean, i, i)
            if ch == "i" or ch == "l" or ch == "I" or ch == "." or ch == ":" or ch == "!" or ch == "|" or ch == "(" or ch == ")" then
                width = width + font_size * 0.24
            elseif ch == " " then
                width = width + font_size * 0.25
            elseif ch == "m" or ch == "w" or ch == "M" or ch == "W" then
                width = width + font_size * 0.66
            elseif b >= 65 and b <= 90 then
                width = width + font_size * 0.52
            else
                width = width + font_size * 0.44
            end
            i = i + 1
        elseif b < 224 then
            width = width + font_size * 0.48
            i = i + 2
        elseif b < 240 then
            -- Symbols (dots, middle dots, hearts)
            width = width + font_size * 0.42
            i = i + 3
        else
            -- 4-byte SMP emoji
            width = width + font_size * 1.05
            i = i + 4
        end
    end
    return width
end

local function update_canvas_res()
    local dims = mp.get_property_native("osd-dimensions")
    if dims and dims.w and dims.h and dims.w > 0 and dims.h > 0 then
        overlay.res_x = math.max(640, round_int(RES_Y * (dims.w / dims.h)))
    else
        overlay.res_x = 1280
    end
end

local function build_rounded_rect_line(x, y, w, h, r, fill_col, fill_opacity, border_col, border_opacity)
    local rx = round_int(x)
    local ry = round_int(y)
    local rw = math.max(8, round_int(w))
    local rh = math.max(8, round_int(h))
    local rr = math.min(round_int(r), math.floor(rw / 2), math.floor(rh / 2))

    local draw = string.format(
        "m %d 0 l %d 0 b %d 0 %d 0 %d %d l %d %d b %d %d %d %d %d %d l %d %d b 0 %d 0 %d 0 %d l 0 %d b 0 0 0 0 %d 0",
        rr,
        rw - rr,
        rw, rw, rw, rr,
        rw, rh - rr,
        rw, rh, rw, rh, rw - rr, rh,
        rr, rh,
        rh, rh, rh - rr,
        rr,
        rr
    )

    return string.format(
        "{\\an7\\pos(%d,%d)\\bord1.2\\shad0\\1c%s\\1a%s\\3c%s\\3a%s\\p1}%s{\\p0}",
        rx,
        ry,
        fill_col,
        alpha_hex(fill_opacity),
        border_col,
        alpha_hex(border_opacity),
        draw
    )
end

local function tone_color(tone)
    if tone == "accent" then return COL_MINT end
    if tone == "muted" then return COL_CORAL end
    if tone == "warn" then return COL_AMBER end
    return COL_GRAY
end

local render_hud -- forward declaration

local function ensure_anim_timer()
    if anim_timer then return end
    anim_timer = mp.add_periodic_timer(0.05, function()
        render_hud()
    end)
end

local function stop_anim_timer()
    if anim_timer then
        anim_timer:kill()
        anim_timer = nil
    end
end

-- Draw a multi-layer vector icon with its top-left corner at (x, y), `size` virtual px square.
local function push_icon_events(lines, id, x, y, size, opacity)
    local icon = ICONS[id] or ICONS.sparkle
    local scale = round_int(size / ICON_BOX * 100)
    local a = alpha_hex(opacity)
    for _, layer in ipairs(icon.layers) do
        lines[#lines + 1] = string.format(
            "{\\an7\\pos(%d,%d)\\bord0\\shad0\\fscx%d\\fscy%d\\1c%s\\1a%s\\p2}%s{\\p0}",
            round_int(x), round_int(y), scale, scale, layer.col, a, layer.path
        )
    end
end

-- Single-color inline icon that flows with text inside one ASS line.
local function inline_icon(id, fs, text_col)
    local icon = ICONS[id] or ICONS.sparkle
    local scale = round_int(fs * INLINE_ICON_SCALE / ICON_BOX * 100)
    return string.format(
        "{\\fscx%d\\fscy%d\\1c%s\\pbo%d\\p2}%s%s{\\p0\\fscx100\\fscy100\\1c%s}",
        scale, scale, icon.glyph.col, INLINE_ICON_PBO, icon.glyph.path, INLINE_ICON_PAD, text_col
    )
end

local function inline_icon_width(fs)
    return fs * INLINE_ICON_SCALE * 72 / 64
end

-- Cut a UTF-8 string so its estimated width fits `max_w` (never splits a multi-byte char).
local function truncate_to_width(text, fs, max_w)
    if estimate_text_width(text, fs) <= max_w then return text, false end
    local ell_w = estimate_text_width("…", fs)
    local out = ""
    local i = 1
    local len = #text
    while i <= len do
        local b = string.byte(text, i)
        local n = 1
        if b >= 240 then n = 4 elseif b >= 224 then n = 3 elseif b >= 192 then n = 2 end
        local candidate = out .. string.sub(text, i, i + n - 1)
        if estimate_text_width(candidate, fs) + ell_w > max_w then break end
        out = candidate
        i = i + n
    end
    return (out:gsub("%s+$", "")) .. "…", true
end

-- Build one ASS text run from chat segments, capped at `max_w`. Returns ass, estimated width.
local function build_segments_ass(segments, fs, max_w, text_col)
    local parts = {}
    local width = 0
    for _, seg in ipairs(segments) do
        if seg.t == "icon" then
            local w = inline_icon_width(fs)
            if width + w > max_w then
                parts[#parts + 1] = "…"
                width = width + estimate_text_width("…", fs)
                break
            end
            parts[#parts + 1] = inline_icon(seg.id, fs, text_col)
            width = width + w
        elseif seg.t == "text" then
            local clean = strip_unrenderable(seg.v)
            local fitted, cut = truncate_to_width(clean, fs, max_w - width)
            parts[#parts + 1] = ass_escape(fitted)
            width = width + estimate_text_width(fitted, fs)
            if cut then break end
        end
    end
    return table.concat(parts), width
end

local function fade_opacity(item, now, fade_in_sec, fade_out_sec)
    local age = math.max(0, now - item.createdAt)
    local fade_in = clamp(age / fade_in_sec, 0, 1)
    local fade_out = clamp((item.expiresAt - now) / fade_out_sec, 0, 1)
    return fade_in * fade_out
end

local function expire_list(list, now)
    if #list == 0 then return list end
    local kept = {}
    for _, item in ipairs(list) do
        if now < item.expiresAt then
            kept[#kept + 1] = item
        end
    end
    return kept
end

-- Last part of `text` that fits `max_w`, so the caret end stays visible while typing.
local function tail_to_width(text, fs, max_w)
    local start = #text + 1
    local width = 0
    while start > 1 do
        local i = start - 1
        while i > 1 and string.byte(text, i) >= 128 and string.byte(text, i) < 192 do
            i = i - 1
        end
        width = width + estimate_text_width(string.sub(text, i, start - 1), fs)
        if width > max_w then break end
        start = i
    end
    return string.sub(text, start)
end

-- Chat box, right-aligned under the chat cards. Returns its height.
local function push_chat_input(lines, right_x, y)
    local h = 30
    local fs = 14
    local pad_x = 13
    local x = right_x - CHAT_INPUT_W
    lines[#lines + 1] = build_rounded_rect_line(
        x, y, CHAT_INPUT_W, h, 15, COL_BG, 0.92, COL_MINT, 0.90
    )
    local body
    if chat_input == "" then
        body = string.format(
            "{\\1c%s}|{\\1c%s} Message your room  ·  Enter to send, Esc to cancel", COL_MINT, COL_GRAY
        )
    else
        -- libass has no color emoji: preview them as a plain smiley (the real emoji is sent)
        local shown = chat_input:gsub("[\240-\244][\128-\191][\128-\191][\128-\191]", "☺")
        shown = tail_to_width(shown, fs, CHAT_INPUT_W - pad_x * 2 - 10)
        body = string.format("{\\1c%s}%s{\\1c%s}|", COL_WHITE, ass_escape(shown), COL_MINT)
    end
    lines[#lines + 1] = string.format(
        "{\\an4\\q2\\pos(%d,%d)\\fs%d\\bord0\\shad0}%s",
        round_int(x + pad_x), round_int(y + h / 2), fs, body
    )
    return h
end

render_hud = function()
    local now = mp.get_time()

    if active_toast and now >= active_toast.expiresAt then
        active_toast = nil
    end
    reactions = expire_list(reactions, now)
    if chat_input ~= nil then
        -- Keep the conversation up while replying so the box doesn't move under the typist
        for _, item in ipairs(chats) do
            item.expiresAt = math.max(item.expiresAt, now + 1.5)
        end
    end
    chats = expire_list(chats, now)

    local needs_anim = (active_toast ~= nil) or (#reactions > 0) or (#chats > 0)
    if needs_anim then
        ensure_anim_timer()
    else
        stop_anim_timer()
    end

    if (not voice_state.active) and (not needs_anim) and chat_input == nil then
        overlay.data = ""
        overlay:update()
        return
    end

    update_canvas_res()
    local lines = {}
    local right_x = overlay.res_x - RIGHT_MARGIN
    local cursor_y = TOP_MARGIN

    -- 1. Compact Top-Right Voice Status Pill (only shown when voice chat is active)
    if voice_state.active then
        local pill_h = 22
        local fs = 12
        local pad_x = 10

        local mic_dot_col = COL_MINT
        local mic_text_col = COL_WHITE
        local mic_label = "Mic"
        if voice_state.pttActive then
            mic_dot_col = COL_AMBER
            mic_text_col = COL_AMBER
            mic_label = "PTT"
        elseif voice_state.muted then
            mic_dot_col = COL_CORAL
            mic_text_col = COL_CORAL
            mic_label = "Muted"
        elseif voice_state.selfSpeaking then
            mic_dot_col = COL_MINT
            mic_text_col = COL_MINT
            mic_label = "Mic"
        end

        local partner_name = voice_state.partnerName and strip_unrenderable(voice_state.partnerName) or ""
        local partner_raw = ""
        local partner_ass = ""
        local partner_speaking = voice_state.partnerSpeaking and (not voice_state.partnerMuted)

        if voice_state.partnerCount == 0 or partner_name == "" then
            partner_raw = "Waiting…"
            partner_ass = string.format("{\\1c%s}Waiting…", COL_DIM)
        elseif partner_speaking then
            partner_raw = "● " .. partner_name
            partner_ass = string.format(
                "{\\fs9\\1c%s}●{\\fs%d\\1c%s} %s",
                COL_MINT,
                fs,
                COL_MINT,
                ass_escape(partner_name)
            )
        elseif voice_state.partnerMuted then
            partner_raw = partner_name .. " (muted)"
            partner_ass = string.format("{\\1c%s}%s (muted)", COL_GRAY, ass_escape(partner_name))
        elseif not voice_state.partnerConnected then
            partner_raw = partner_name .. "…"
            partner_ass = string.format("{\\1c%s}%s…", COL_DIM, ass_escape(partner_name))
        else
            partner_raw = partner_name
            partner_ass = string.format("{\\1c%s}%s", COL_GRAY, ass_escape(partner_name))
        end

        local full_plain = "● " .. mic_label .. " · " .. partner_raw
        local pill_w = math.max(72, round_int(estimate_text_width(full_plain, fs) + pad_x * 2 + 4))
        local pill_x = right_x - pill_w

        local highlighted = voice_state.pttActive or partner_speaking or (voice_state.selfSpeaking and not voice_state.muted)
        local border_col = COL_BORDER_IDLE
        if voice_state.pttActive then
            border_col = COL_AMBER
        elseif partner_speaking or (voice_state.selfSpeaking and not voice_state.muted) then
            border_col = COL_MINT
        elseif voice_state.muted then
            border_col = COL_BORDER_MUTED
        end

        -- Stay subtle and unobtrusive when nobody is talking; brighten cleanly when active.
        local bg_opacity = highlighted and 0.84 or 0.48
        local border_opacity = highlighted and 0.88 or 0.40
        local text_opacity = highlighted and 0.98 or 0.68

        lines[#lines + 1] = build_rounded_rect_line(
            pill_x, cursor_y, pill_w, pill_h, 11,
            COL_BG, bg_opacity, border_col, border_opacity
        )

        local text_y = round_int(cursor_y + pill_h / 2)
        local text_alpha = alpha_hex(text_opacity)
        lines[#lines + 1] = string.format(
            "{\\an5\\pos(%d,%d)\\fs%d\\bord0\\shad0\\1a%s}{\\fs9\\1c%s}●{\\fs%d\\1c%s} %s{\\1c%s} · %s",
            round_int(pill_x + pill_w / 2),
            text_y,
            fs,
            text_alpha,
            mic_dot_col,
            fs,
            mic_text_col,
            ass_escape(mic_label),
            COL_DIM,
            partner_ass
        )

        cursor_y = cursor_y + pill_h + STACK_GAP
    end

    -- 2. Short Toast Alert (beneath pill or top-right)
    if active_toast then
        local remaining = active_toast.expiresAt - now
        local fade = clamp(remaining / 0.30, 0, 1)
        local pill_h = 26
        local fs = 13
        local pad_x = 12
        local dot_col = tone_color(active_toast.tone)
        local border_col = (active_toast.tone == "accent" and COL_MINT)
            or (active_toast.tone == "muted" and COL_BORDER_MUTED)
            or (active_toast.tone == "warn" and COL_AMBER)
            or COL_BORDER_IDLE

        local text = strip_unrenderable(active_toast.text)
        local plain = "● " .. text
        local pill_w = math.max(96, round_int(estimate_text_width(plain, fs) + pad_x * 2 + 6))
        local pill_x = right_x - pill_w

        lines[#lines + 1] = build_rounded_rect_line(
            pill_x, cursor_y, pill_w, pill_h, 13,
            COL_BG, 0.82 * fade, border_col, 0.85 * fade
        )

        local text_y = round_int(cursor_y + pill_h / 2)
        lines[#lines + 1] = string.format(
            "{\\an6\\pos(%d,%d)\\fs%d\\bord0\\shad0\\1a%s}{\\fs10\\1c%s}●{\\fs%d\\1c%s} %s",
            right_x - pad_x,
            text_y,
            fs,
            alpha_hex(0.96 * fade),
            dot_col,
            fs,
            COL_WHITE,
            ass_escape(text)
        )

        cursor_y = cursor_y + pill_h + STACK_GAP
    end

    -- 3. Room chat cards ("Amrita  message"), oldest on top, fading out after a few seconds
    for _, item in ipairs(chats) do
        local opacity = fade_opacity(item, now, 0.18, 0.50)
        local pill_h = 30
        local fs = 14
        local pad_x = 13
        local name_col = item.fromSelf and COL_GRAY or COL_MINT
        local name = truncate_to_width(item.senderName, fs, 140)
        local name_w = estimate_text_width(name, fs)
        local gap_w = estimate_text_width("  ", fs)
        local body_ass, body_w = build_segments_ass(
            item.segments, fs, CHAT_MAX_TEXT_W - name_w - gap_w, COL_WHITE
        )
        local pill_w = math.max(120, round_int(name_w + gap_w + body_w + pad_x * 2 + 6))
        local pill_x = right_x - pill_w
        local border_col = item.fromSelf and COL_BORDER_IDLE or COL_MINT

        lines[#lines + 1] = build_rounded_rect_line(
            pill_x, cursor_y, pill_w, pill_h, 15,
            COL_BG, 0.86 * opacity, border_col, (item.fromSelf and 0.6 or 0.55) * opacity
        )
        lines[#lines + 1] = string.format(
            "{\\an6\\pos(%d,%d)\\fs%d\\bord0\\shad0\\1a%s}{\\b1\\1c%s}%s{\\b0\\1c%s}  %s",
            right_x - pad_x,
            round_int(cursor_y + pill_h / 2),
            fs,
            alpha_hex(0.98 * opacity),
            name_col,
            ass_escape(name),
            COL_WHITE,
            body_ass
        )
        cursor_y = cursor_y + pill_h + STACK_GAP
    end

    -- Tell the viewer they can answer without leaving the player
    local last_received = nil
    for _, item in ipairs(chats) do
        if not item.fromSelf then last_received = item end
    end
    if last_received and chat_input == nil then
        lines[#lines + 1] = string.format(
            "{\\an9\\pos(%d,%d)\\fs14\\bord1\\3c%s\\shad0\\1c%s\\alpha%s}%s to reply",
            right_x - 13, cursor_y - 2, COL_BG, COL_GRAY,
            alpha_hex(0.9 * fade_opacity(last_received, now, 0.18, 0.50)), CHAT_KEY_LABEL
        )
        cursor_y = cursor_y + 17
    end
    if chat_input ~= nil then
        cursor_y = cursor_y + push_chat_input(lines, right_x, cursor_y) + STACK_GAP
    end

    -- 4. Floating reaction bursts: crisp vector icon pinned at the right edge, meta to its left
    local react_base_y = cursor_y + REACTION_DRIFT_PX
    for idx, item in ipairs(reactions) do
        local age = math.max(0, now - item.createdAt)
        local duration = math.max(0.5, item.expiresAt - item.createdAt)
        local progress = clamp(age / duration, 0, 1)
        local opacity = fade_opacity(item, now, 0.14, 0.50)

        -- Gentle upward float that never reaches the card above
        local drift_y = -round_int(progress * REACTION_DRIFT_PX)
        local y = react_base_y + (idx - 1) * 38 + drift_y
        local pill_h = 32
        local fs = 14
        local pad_x = 12
        local icon_size = 22

        local label = strip_unrenderable(item.label or "")
        local sender = strip_unrenderable(item.senderName or "")
        local meta = ""
        if #sender > 0 and #label > 0 then
            meta = sender .. " · " .. label
        elseif #sender > 0 then
            meta = sender
        else
            meta = label
        end

        local meta_w = #meta > 0 and (estimate_text_width(meta, fs) + 8) or 0
        local pill_w = math.max(pill_h + 6, round_int(meta_w + icon_size + pad_x * 2))
        local pill_x = right_x - pill_w
        local border_col = item.fromSelf and COL_BORDER_IDLE or COL_MINT

        lines[#lines + 1] = build_rounded_rect_line(
            pill_x, y, pill_w, pill_h, 16,
            COL_BG, 0.85 * opacity, border_col, 0.90 * opacity
        )

        local icon_x = right_x - pad_x - icon_size + 2
        push_icon_events(lines, item.icon, icon_x, y + (pill_h - icon_size) / 2, icon_size, opacity)

        if #meta > 0 then
            lines[#lines + 1] = string.format(
                "{\\an6\\pos(%d,%d)\\fs%d\\bord0\\shad0\\1a%s\\1c%s}%s",
                round_int(icon_x - 8),
                round_int(y + pill_h / 2),
                fs,
                alpha_hex(0.98 * opacity),
                item.fromSelf and COL_GRAY or COL_WHITE,
                ass_escape(meta)
            )
        end
    end

    overlay.data = table.concat(lines, "\n")
    overlay:update()
end

-- Inbound IPC messages from Watch Together Electron controller
mp.register_script_message(STATE_MSG, function(raw_json)
    if type(raw_json) ~= "string" then return end
    local ok, parsed = pcall(utils.parse_json, raw_json)
    if not ok or type(parsed) ~= "table" then return end

    voice_state.active = parsed.active == true
    voice_state.muted = parsed.muted == true
    voice_state.selfSpeaking = parsed.selfSpeaking == true
    voice_state.pttActive = parsed.pttActive == true
    voice_state.partnerName = type(parsed.partnerName) == "string" and parsed.partnerName or nil
    voice_state.partnerConnected = parsed.partnerConnected == true
    voice_state.partnerMuted = parsed.partnerMuted == true
    voice_state.partnerSpeaking = parsed.partnerSpeaking == true
    voice_state.partnerCount = type(parsed.partnerCount) == "number" and parsed.partnerCount or 0
    voice_state.voiceVolumePct = type(parsed.voiceVolumePct) == "number" and parsed.voiceVolumePct or 100
    voice_state.duckingActive = parsed.duckingActive == true

    render_hud()
end)

mp.register_script_message(TOAST_MSG, function(raw_json)
    if type(raw_json) ~= "string" then return end
    local ok, parsed = pcall(utils.parse_json, raw_json)
    if not ok or type(parsed) ~= "table" then return end
    if type(parsed.text) ~= "string" or #parsed.text == 0 then return end

    local now = mp.get_time()
    local duration_sec = (type(parsed.durationMs) == "number" and parsed.durationMs or 2000) / 1000
    duration_sec = clamp(duration_sec, 0.5, 8.0)

    active_toast = {
        text = parsed.text,
        tone = type(parsed.tone) == "string" and parsed.tone or "info",
        createdAt = now,
        expiresAt = now + duration_sec,
    }
    render_hud()
end)

mp.register_script_message(REACTION_MSG, function(raw_json)
    if type(raw_json) ~= "string" then return end
    local ok, parsed = pcall(utils.parse_json, raw_json)
    if not ok or type(parsed) ~= "table" then return end
    local emoji = type(parsed.emoji) == "string" and parsed.emoji or ""
    local icon = type(parsed.icon) == "string" and ICONS[parsed.icon] and parsed.icon or nil
    if not icon then
        if #emoji == 0 then return end
        icon = icon_for_emoji(emoji)
    end

    local now = mp.get_time()
    local duration_sec = (type(parsed.durationMs) == "number" and parsed.durationMs or 2400) / 1000
    duration_sec = clamp(duration_sec, 0.8, 6.0)

    reactions[#reactions + 1] = {
        icon = icon,
        label = type(parsed.label) == "string" and parsed.label or "",
        senderName = type(parsed.senderName) == "string" and parsed.senderName or "",
        fromSelf = parsed.fromSelf == true,
        createdAt = now,
        expiresAt = now + duration_sec,
    }
    while #reactions > MAX_REACTIONS do
        table.remove(reactions, 1)
    end
    render_hud()
end)

mp.register_script_message(CHAT_MSG, function(raw_json)
    if type(raw_json) ~= "string" then return end
    local ok, parsed = pcall(utils.parse_json, raw_json)
    if not ok or type(parsed) ~= "table" then return end
    if type(parsed.segments) ~= "table" then return end

    local segments = {}
    for _, seg in ipairs(parsed.segments) do
        if type(seg) == "table" then
            if seg.t == "text" and type(seg.v) == "string" and #seg.v > 0 then
                segments[#segments + 1] = { t = "text", v = seg.v }
            elseif seg.t == "icon" and type(seg.id) == "string" then
                segments[#segments + 1] = { t = "icon", id = ICONS[seg.id] and seg.id or "sparkle" }
            end
        end
        if #segments >= 64 then break end
    end
    if #segments == 0 then return end

    local now = mp.get_time()
    local duration_sec = (type(parsed.durationMs) == "number" and parsed.durationMs or 4500) / 1000
    duration_sec = clamp(duration_sec, 1.5, 8.0)
    local sender = type(parsed.senderName) == "string" and strip_unrenderable(parsed.senderName) or ""
    if #sender == 0 then sender = "Partner" end

    chats[#chats + 1] = {
        senderName = sender,
        segments = segments,
        fromSelf = parsed.fromSelf == true,
        createdAt = now,
        expiresAt = now + duration_sec,
    }
    while #chats > MAX_CHATS do
        table.remove(chats, 1)
    end
    render_hud()
end)

-- Outbound In-Player Hotkeys (active only while mpv has focus; non-conflicting with mpv playback keys)
local function emit_action(action, arg)
    if arg ~= nil then
        mp.commandv("script-message", ACTION_MSG, action, tostring(arg))
    else
        mp.commandv("script-message", ACTION_MSG, action)
    end
end

-- Alt+M: Toggle voice mic mute (avoids mpv's `m` audio mute)
mp.add_forced_key_binding("Alt+m", "wt-mic-toggle", function()
    emit_action("mic-toggle")
end)

-- Alt+V: Push-to-Talk hold/release (avoids mpv's `v` subtitle visibility toggle)
mp.add_forced_key_binding("Alt+v", "wt-ptt", function(evt)
    if not evt then return end
    if evt.event == "down" then
        emit_action("ptt-down")
    elseif evt.event == "up" then
        emit_action("ptt-up")
    end
end, { complex = true, repeatable = false })

-- Alt+Up / Alt+Down: Partner voice volume +/- 10% (avoids macOS Ctrl+Up Mission Control & mpv 9/0 movie volume)
mp.add_forced_key_binding("Alt+UP", "wt-voice-vol-up", function()
    emit_action("voice-vol-delta", 10)
end, { repeatable = true })

mp.add_forced_key_binding("Alt+DOWN", "wt-voice-vol-down", function()
    emit_action("voice-vol-delta", -10)
end, { repeatable = true })

-- Alt+1 .. Alt+5: Floating emoji reaction bursts (avoids mpv's 1-8 video equalizer keys)
for slot = 1, 5 do
    mp.add_forced_key_binding("Alt+" .. tostring(slot), "wt-react-" .. tostring(slot), function()
        emit_action("reaction", slot)
    end)
end

-- When streaming over HTTP (wt-stream=1), route j/J subtitle cycling through Watch Together
-- so embedded text subtitles are extracted externally instead of triggering mpv's demuxer
-- refresh seek (which flushes the entire forward video cache).
local function bind_sub_cycle_keys()
    if mp.get_opt("wt-stream") ~= "1" then return end
    mp.add_forced_key_binding("j", "wt-sub-cycle-next", function()
        emit_action("sub-cycle", "next")
    end)
    mp.add_forced_key_binding("J", "wt-sub-cycle-prev", function()
        emit_action("sub-cycle", "prev")
    end)
end
bind_sub_cycle_keys()

-- Alt+C: type a chat message without leaving the player. While the box is open every printable
-- key goes into it, and navigation keys are swallowed so they can't seek the room.
local CHAT_SWALLOWED_KEYS = {
    "LEFT", "RIGHT", "UP", "DOWN", "HOME", "END", "PGUP", "PGDWN", "DEL", "TAB",
}

local function close_chat_input()
    if chat_input == nil then return end
    chat_input = nil
    for _, name in ipairs({ "text", "enter", "kp-enter", "esc", "bs" }) do
        mp.remove_key_binding("wt-chat-" .. name)
    end
    for _, key in ipairs(CHAT_SWALLOWED_KEYS) do
        mp.remove_key_binding("wt-chat-" .. key)
    end
    bind_sub_cycle_keys()
    render_hud()
end

local function submit_chat_input()
    local text = chat_input or ""
    close_chat_input()
    if text:find("%S") then emit_action("chat-send", text) end
end

local function open_chat_input()
    chat_input = ""
    -- An exact `j` binding would win over any_unicode and make the letter untypable
    mp.remove_key_binding("wt-sub-cycle-next")
    mp.remove_key_binding("wt-sub-cycle-prev")
    mp.add_forced_key_binding("any_unicode", "wt-chat-text", function(evt)
        if chat_input == nil or not evt or evt.event == "up" or not evt.key_text then return end
        local _, count = chat_input:gsub("[^\128-\191]", "")
        if count >= CHAT_INPUT_MAX_CHARS then return end
        chat_input = chat_input .. evt.key_text
        render_hud()
    end, { complex = true, repeatable = true })
    mp.add_forced_key_binding("BS", "wt-chat-bs", function()
        if chat_input == nil then return end
        chat_input = chat_input:gsub("[^\128-\191][\128-\191]*$", "")
        render_hud()
    end, { repeatable = true })
    mp.add_forced_key_binding("ENTER", "wt-chat-enter", submit_chat_input)
    mp.add_forced_key_binding("KP_ENTER", "wt-chat-kp-enter", submit_chat_input)
    mp.add_forced_key_binding("ESC", "wt-chat-esc", close_chat_input)
    for _, key in ipairs(CHAT_SWALLOWED_KEYS) do
        mp.add_forced_key_binding(key, "wt-chat-" .. key, function() end, { repeatable = true })
    end
    render_hud()
end

mp.add_forced_key_binding("Alt+c", "wt-chat-toggle", function()
    if chat_input == nil then open_chat_input() else close_chat_input() end
end)

mp.observe_property("osd-dimensions", "native", function()
    if voice_state.active or active_toast or #reactions > 0 or #chats > 0 or chat_input ~= nil then
        render_hud()
    end
end)

mp.register_event("shutdown", function()
    stop_anim_timer()
    overlay.data = ""
    overlay:update()
end)

-- Signal Electron IPC once initialized so active voice state immediately syncs on mpv startup
mp.add_timeout(0.15, function()
    emit_action("hud-ready")
end)
