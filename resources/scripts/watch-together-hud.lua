-- Watch Together In-MPV Companion HUD & Voice Hotkeys
-- Bundled Lua script loaded via --script=... when Watch Together launches mpv.
-- Lua 5.1 / LuaJIT compatible (zero external dependencies).

local mp = require("mp")
local utils = require("mp.utils")

local ACTION_MSG = "wt-hud-action"
local STATE_MSG = "wt-hud-state"
local TOAST_MSG = "wt-hud-toast"
local REACTION_MSG = "wt-hud-reaction"

local RES_Y = 720
local RIGHT_MARGIN = 18
local TOP_MARGIN = 16
local MAX_REACTIONS = 4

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

-- Escape dynamic text safely for ASS dialogue events
local function ass_escape(raw)
    if type(raw) ~= "string" then return "" end
    local s = strip_variation_selectors(raw)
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

render_hud = function()
    local now = mp.get_time()

    -- Expire finished toast
    if active_toast and now >= active_toast.expiresAt then
        active_toast = nil
    end

    -- Expire finished reactions
    if #reactions > 0 then
        local kept = {}
        for _, item in ipairs(reactions) do
            if now < item.expiresAt then
                kept[#kept + 1] = item
            end
        end
        reactions = kept
    end

    local needs_anim = (active_toast ~= nil) or (#reactions > 0)
    if needs_anim then
        ensure_anim_timer()
    else
        stop_anim_timer()
    end

    if (not voice_state.active) and (not active_toast) and (#reactions == 0) then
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

        local partner_raw = ""
        local partner_ass = ""
        local partner_speaking = voice_state.partnerSpeaking and (not voice_state.partnerMuted)

        if voice_state.partnerCount == 0 or not voice_state.partnerName or voice_state.partnerName == "" then
            partner_raw = "Waiting…"
            partner_ass = string.format("{\\1c%s}Waiting…", COL_DIM)
        elseif partner_speaking then
            partner_raw = "● " .. voice_state.partnerName
            partner_ass = string.format(
                "{\\fs9\\1c%s}●{\\fs%d\\1c%s} %s",
                COL_MINT,
                fs,
                COL_MINT,
                ass_escape(voice_state.partnerName)
            )
        elseif voice_state.partnerMuted then
            partner_raw = voice_state.partnerName .. " (muted)"
            partner_ass = string.format("{\\1c%s}%s (muted)", COL_GRAY, ass_escape(voice_state.partnerName))
        elseif not voice_state.partnerConnected then
            partner_raw = voice_state.partnerName .. "…"
            partner_ass = string.format("{\\1c%s}%s…", COL_DIM, ass_escape(voice_state.partnerName))
        else
            partner_raw = voice_state.partnerName
            partner_ass = string.format("{\\1c%s}%s", COL_GRAY, ass_escape(voice_state.partnerName))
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

        cursor_y = cursor_y + pill_h + 6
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

        local plain = "● " .. active_toast.text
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
            ass_escape(active_toast.text)
        )

        cursor_y = cursor_y + pill_h + 8
    end

    -- 3. Floating Emoji Reaction Bursts (gently drifting upward & fading out)
    local react_base_y = cursor_y + 4
    for idx, item in ipairs(reactions) do
        local age = math.max(0, now - item.createdAt)
        local duration = math.max(0.5, item.expiresAt - item.createdAt)
        local progress = clamp(age / duration, 0, 1)

        local fade_in = clamp(age / 0.14, 0, 1)
        local fade_out = clamp((item.expiresAt - now) / 0.50, 0, 1)
        local opacity = fade_in * fade_out

        -- Gentle upward float (up to 18px over lifetime)
        local drift_y = -round_int(progress * 18)
        local y = react_base_y + (idx - 1) * 38 + drift_y
        local pill_h = 32
        local fs = 15
        local pad_x = 14

        local meta = ""
        if item.label and #item.label > 0 and item.senderName and #item.senderName > 0 then
            meta = item.label .. " · " .. item.senderName
        elseif item.senderName and #item.senderName > 0 then
            meta = item.senderName
        elseif item.label and #item.label > 0 then
            meta = item.label
        end

        local plain = item.emoji .. (#meta > 0 and (" " .. meta) or "")
        local pill_w = math.max(84, round_int(estimate_text_width(plain, fs) + pad_x * 2 + 12))
        local pill_x = right_x - pill_w
        local border_col = item.fromSelf and COL_BORDER_IDLE or COL_MINT

        lines[#lines + 1] = build_rounded_rect_line(
            pill_x, y, pill_w, pill_h, 16,
            COL_BG, 0.85 * opacity, border_col, 0.90 * opacity
        )

        local text_y = round_int(y + pill_h / 2)
        local text_alpha = alpha_hex(0.98 * opacity)
        if #meta > 0 then
            lines[#lines + 1] = string.format(
                "{\\an6\\pos(%d,%d)\\bord0\\shad0\\1a%s}{\\fs18\\1c%s}%s{\\fs14\\1c%s}  %s",
                right_x - pad_x,
                text_y,
                text_alpha,
                COL_WHITE,
                ass_escape(item.emoji),
                item.fromSelf and COL_GRAY or COL_WHITE,
                ass_escape(meta)
            )
        else
            lines[#lines + 1] = string.format(
                "{\\an6\\pos(%d,%d)\\bord0\\shad0\\1a%s}{\\fs19\\1c%s}%s",
                right_x - pad_x,
                text_y,
                text_alpha,
                COL_WHITE,
                ass_escape(item.emoji)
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
    if type(parsed.emoji) ~= "string" or #parsed.emoji == 0 then return end

    local now = mp.get_time()
    local duration_sec = (type(parsed.durationMs) == "number" and parsed.durationMs or 2400) / 1000
    duration_sec = clamp(duration_sec, 0.8, 6.0)

    reactions[#reactions + 1] = {
        emoji = parsed.emoji,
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
if mp.get_opt("wt-stream") == "1" then
    mp.add_forced_key_binding("j", "wt-sub-cycle-next", function()
        emit_action("sub-cycle", "next")
    end)
    mp.add_forced_key_binding("J", "wt-sub-cycle-prev", function()
        emit_action("sub-cycle", "prev")
    end)
end

mp.observe_property("osd-dimensions", "native", function()
    if voice_state.active or active_toast or #reactions > 0 then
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
