# dmg.py is the dmgbuild layout of the honk disk image. `task dmg` runs it.
# The window size and icon centers match tools/dmg-background.swift, but here
# they count from the top left.
#
#   uvx dmgbuild -s tools/dmg.py honk honk.dmg

app = "honk.app"

files = [app]
symlinks = {"Applications": "/Applications"}
icon = "honk.icns"
background = "dmg-background.tiff"

# The height adds 28 pt for the title bar, so the 400 pt background fits.
window_rect = ((200, 200), (640, 428))
icon_size = 128
text_size = 13
icon_locations = {app: (170, 210), "Applications": (470, 210)}

show_status_bar = False
show_tab_view = False
show_toolbar = False
show_pathbar = False
show_sidebar = False
default_view = "icon-view"
format = "UDZO"
