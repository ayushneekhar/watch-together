// Minimal typings for the parts of fengari (Lua 5.3 VM in JS) used by the HUD script tests.
declare module 'fengari' {
  type LuaState = unknown;
  export const lua: {
    LUA_OK: number;
    lua_pcall: (L: LuaState, nargs: number, nresults: number, msgh: number) => number;
    lua_tojsstring: (L: LuaState, idx: number) => string;
    lua_pushstring: (L: LuaState, s: Uint8Array) => void;
    lua_setglobal: (L: LuaState, name: Uint8Array) => void;
    lua_getglobal: (L: LuaState, name: Uint8Array) => number;
    lua_pop: (L: LuaState, n: number) => void;
  };
  export const lauxlib: {
    luaL_newstate: () => LuaState;
    luaL_loadbuffer: (
      L: LuaState,
      buff: Uint8Array,
      size: number | null,
      name: Uint8Array,
    ) => number;
  };
  export const lualib: {
    luaL_openlibs: (L: LuaState) => void;
  };
  export function to_luastring(s: string): Uint8Array;
}
