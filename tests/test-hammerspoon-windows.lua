-- Both physical keys can share Hammerspoon's displayed hotkey name, ⌘$.
local bindings, taps, cycles = {}, {}, 0
local target = { focus = function() cycles = cycles + 1 end }
local app = { allWindows = function() return { {}, target } end }
local front = { application = function() return app end }
local function noop() end
hs = {
  logger = { new = function() return {} end },
  keycodes = { map = { tab = 48, ["$"] = 10, [10] = "$", [50] = "$" } },
  window = {
    focusedWindow = function() return front end,
    filter = { new = noop },
    switcher = { new = function() return { ui = {} } end },
  },
  hotkey = {
    systemAssigned = noop,
    assignable = function() return true end,
    bind = function(mods, key, callback)
      if #mods == 1 and mods[1] == "cmd" then
        bindings[#bindings + 1] = { key = key, press = callback }
      end
      return {}
    end,
  },
  eventtap = {
    event = { types = { keyDown = 1 } },
    new = function(_, callback)
      return { start = function() taps[#taps + 1] = callback end }
    end,
  },
}

dofile("modules/home/hammerspoon/windows.lua").setup()
assert(#bindings == 1, "duplicate Cmd+$ registrations shadow the Bépo key")
assert(bindings[1].key == 10)
local function keyDown(code, flags)
  local event = {
    getFlags = function() return flags end,
    getKeyCode = function() return code end,
    getCharacters = function() return hs.keycodes.map[code] end,
  }
  for _, tap in ipairs(taps) do if tap(event) then return true end end
  return false
end
assert(not keyDown(10, { cmd = true }), "leave the registered key to hs.hotkey")
bindings[1].press()
assert(cycles == 1)
assert(keyDown(50, { cmd = true }))
assert(cycles == 2)
assert(not keyDown(50, { cmd = true, shift = true }))
assert(not keyDown(50, {}))
assert(cycles == 2)
