import fs from 'node:fs';
import path from 'node:path';
import { lauxlib, lua, lualib, to_luastring } from 'fengari';

export const HUD_SCRIPT_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  'resources',
  'scripts',
  'watch-together-hud.lua',
);

/**
 * Lua prelude that stubs the parts of mpv's scripting API used by watch-together-hud.lua,
 * plus a small JSON decoder standing in for mp.utils.parse_json.
 */
const PRELUDE = String.raw`
__wt = { now = 100.0, messages = {}, bindings = {}, commands = {}, updates = 0, overlay = nil }

local function decode_json(str)
  local pos = 1
  local function ws() pos = string.find(str, "[^ \t\r\n]", pos) or (#str + 1) end
  local value
  local function utf8_char(cp)
    if cp < 0x80 then return string.char(cp) end
    if cp < 0x800 then return string.char(0xC0 + (cp >> 6), 0x80 + (cp & 0x3F)) end
    if cp < 0x10000 then
      return string.char(0xE0 + (cp >> 12), 0x80 + ((cp >> 6) & 0x3F), 0x80 + (cp & 0x3F))
    end
    return string.char(0xF0 + (cp >> 18), 0x80 + ((cp >> 12) & 0x3F), 0x80 + ((cp >> 6) & 0x3F), 0x80 + (cp & 0x3F))
  end
  local function str_val()
    pos = pos + 1
    local out = {}
    while true do
      local c = string.sub(str, pos, pos)
      if c == '"' then pos = pos + 1; return table.concat(out) end
      if c == "\\" then
        local e = string.sub(str, pos + 1, pos + 1)
        if e == "u" then
          local cp = tonumber(string.sub(str, pos + 2, pos + 5), 16)
          pos = pos + 6
          if cp >= 0xD800 and cp <= 0xDBFF and string.sub(str, pos, pos + 1) == "\\u" then
            local lo = tonumber(string.sub(str, pos + 2, pos + 5), 16)
            cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00)
            pos = pos + 6
          end
          out[#out + 1] = utf8_char(cp)
        else
          local map = { n = "\n", t = "\t", r = "\r", b = "\b", f = "\f" }
          out[#out + 1] = map[e] or e
          pos = pos + 2
        end
      else
        out[#out + 1] = c
        pos = pos + 1
      end
    end
  end
  value = function()
    ws()
    local c = string.sub(str, pos, pos)
    if c == "{" then
      pos = pos + 1
      local t = {}
      ws()
      if string.sub(str, pos, pos) == "}" then pos = pos + 1; return t end
      while true do
        ws()
        local k = str_val()
        ws(); pos = pos + 1 -- colon
        t[k] = value()
        ws()
        local d = string.sub(str, pos, pos); pos = pos + 1
        if d == "}" then return t end
      end
    elseif c == "[" then
      pos = pos + 1
      local t = {}
      ws()
      if string.sub(str, pos, pos) == "]" then pos = pos + 1; return t end
      while true do
        t[#t + 1] = value()
        ws()
        local d = string.sub(str, pos, pos); pos = pos + 1
        if d == "]" then return t end
      end
    elseif c == '"' then
      return str_val()
    elseif string.sub(str, pos, pos + 3) == "true" then pos = pos + 4; return true
    elseif string.sub(str, pos, pos + 4) == "false" then pos = pos + 5; return false
    elseif string.sub(str, pos, pos + 3) == "null" then pos = pos + 4; return nil
    else
      local num = string.match(str, "^-?%d+%.?%d*[eE]?[-+]?%d*", pos)
      pos = pos + #num
      return tonumber(num)
    end
  end
  return value()
end

local mp = {}
function mp.get_time() return __wt.now end
function mp.create_osd_overlay(fmt)
  local ov = { format = fmt, data = "", res_x = 0, res_y = 0 }
  function ov.update(self) __wt.updates = __wt.updates + 1 end
  __wt.overlay = ov
  return ov
end
function mp.get_property_native(name)
  if name == "osd-dimensions" then return { w = 1920, h = 1080 } end
  return nil
end
function mp.register_script_message(name, fn) __wt.messages[name] = fn end
function mp.add_periodic_timer(_, fn) return { kill = function() end, fn = fn } end
function mp.add_timeout(_, fn) return { kill = function() end, fn = fn } end
function mp.add_forced_key_binding(key, name, fn, opts) __wt.bindings[#__wt.bindings + 1] = { key = key, name = name, fn = fn } end
function mp.remove_key_binding(name)
  for i = #__wt.bindings, 1, -1 do
    if __wt.bindings[i].name == name then table.remove(__wt.bindings, i) end
  end
end
function mp.get_property(name) return nil end
function mp.commandv(...) __wt.commands[#__wt.commands + 1] = table.concat({ ... }, " ") end
function mp.observe_property() end
function mp.register_event() end
function mp.get_opt(name) return name == "wt-stream" and "1" or nil end

-- Like mpv: an exact binding wins, else printable keys fall through to any_unicode
function __wt_press(key)
  for _, want in ipairs({ key, "any_unicode" }) do
    for i = #__wt.bindings, 1, -1 do
      local b = __wt.bindings[i]
      if b.key == want then
        b.fn({ event = "down", key_name = key, key_text = key })
        if want == "any_unicode" then b.fn({ event = "up", key_name = key, key_text = key }) end
        return
      end
    end
  end
end

package.preload["mp"] = function() return mp end
package.preload["mp.utils"] = function() return { parse_json = decode_json } end

function __wt_dispatch(name, payload)
  local fn = __wt.messages[name]
  if not fn then error("no script-message handler for " .. tostring(name)) end
  fn(payload)
end
`;

export interface LuaHudHarness {
  send: (message: string, payload: unknown) => void;
  setTime: (seconds: number) => void;
  overlayData: () => string;
  overlayResX: () => number;
  registeredMessages: () => string[];
  bindings: () => string[];
  press: (...keys: string[]) => void;
  commands: () => string[];
}

function check(L: unknown, status: number, what: string): void {
  if (status !== lua.LUA_OK) {
    const msg = lua.lua_tojsstring(L, -1);
    throw new Error(`${what}: ${msg}`);
  }
}

function runLua(L: unknown, code: string, chunkName: string): void {
  check(L, lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(chunkName)), chunkName);
  check(L, lua.lua_pcall(L, 0, 0, 0), chunkName);
}

function evalString(L: unknown, expr: string): string {
  runLua(L, `__wt_result = tostring(${expr})`, 'eval');
  lua.lua_getglobal(L, to_luastring('__wt_result'));
  const out = lua.lua_tojsstring(L, -1);
  lua.lua_pop(L, 1);
  return out;
}

export function loadHudScript(source = fs.readFileSync(HUD_SCRIPT_PATH, 'utf-8')): LuaHudHarness {
  const L = lauxlib.luaL_newstate();
  lualib.luaL_openlibs(L);
  runLua(L, PRELUDE, 'prelude');
  runLua(L, source, '@watch-together-hud.lua');

  return {
    send(message, payload) {
      lua.lua_pushstring(L, to_luastring(typeof payload === 'string' ? payload : JSON.stringify(payload)));
      lua.lua_setglobal(L, to_luastring('__wt_arg'));
      runLua(L, `__wt_dispatch(${JSON.stringify(message)}, __wt_arg)`, 'dispatch');
    },
    setTime(seconds) {
      runLua(L, `__wt.now = ${seconds}`, 'time');
    },
    overlayData() {
      return evalString(L, '__wt.overlay.data');
    },
    overlayResX() {
      return Number(evalString(L, '__wt.overlay.res_x'));
    },
    press(...keys) {
      for (const key of keys) runLua(L, `__wt_press(${JSON.stringify(key)})`, 'press');
    },
    commands() {
      return evalString(L, 'table.concat(__wt.commands, "\\n")').split('\n').filter(Boolean);
    },
    registeredMessages() {
      const list = evalString(
        L,
        '(function() local t = {} for k in pairs(__wt.messages) do t[#t + 1] = k end table.sort(t) return table.concat(t, ",") end)()',
      );
      return list ? list.split(',') : [];
    },
    bindings() {
      const list = evalString(
        L,
        '(function() local t = {} for _, b in ipairs(__wt.bindings) do t[#t + 1] = b.key end return table.concat(t, ",") end)()',
      );
      return list ? list.split(',') : [];
    },
  };
}

/** Wrap overlay events in a minimal .ass file (mpv OSD defaults) for libass render checks. */
export function toAssFile(events: string, resX: number, resY = 720): string {
  const lines = events
    .split('\n')
    .filter(Boolean)
    .map((e) => `Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,${e}`);
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${resX}`,
    `PlayResY: ${resY}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,sans-serif,30,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...lines,
    '',
  ].join('\n');
}
