"""Builds demo/phone-demo.html: the real display UI in one file, with sample data (mock.js)."""
import base64
import os

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.join(HERE, "..", "web")
read = lambda *p: open(os.path.join(*p), encoding="utf-8").read()  # noqa: E731

html = read(WEB, "index.html")
icon = "data:image/png;base64," + base64.b64encode(open(os.path.join(WEB, "icon.png"), "rb").read()).decode()
css = read(WEB, "style.css") + """
#demo-bar { position: fixed; top: 0; left: 0; right: 0; z-index: 90; background: #f7c04a; color: #2a1d00; font-size: 13px; padding: 4px 10px; text-align: center; }
#demo-bar button { background: none; border: 0; text-decoration: underline; color: inherit; font-size: 13px; padding: 0 4px; }
body { padding-top: 24px; }
"""
html = "\n".join(l for l in html.split("\n") if "/static/manifest" not in l and "apple-touch-icon" not in l)
html = html.replace('<link rel="icon" href="/static/icon.png">', f'<link rel="icon" href="{icon}">')
html = html.replace('<link rel="stylesheet" href="/static/style.css">', f"<style>{css}</style>")
html = html.replace('src="/static/icon.png"', f'src="{icon}"')
html = html.replace("<title>Smart Display</title>", '<title>Smart Display demo</title>\n<meta name="claude:search" content="A touch-screen family calendar and smart-home panel, shown with sample data. Browse today, the calendar, lists, meals and lights, add events and notes, and start timers. Dark night-sky look, like a kitchen smart display.">')
html = html.replace("<body>", '<body>\n<div id="demo-bar">Demo · sample data <button onclick="SD_DEMO.reset()">Reset</button></div>')
html = html.replace('<script src="/static/app.js"></script>',
                    f"<script>{read(HERE, 'mock.js')}</script>\n<script>{read(WEB, 'app.js')}</script>")
assert "/static/" not in html, "something still points at the server"
open(os.path.join(HERE, "phone-demo.html"), "w", encoding="utf-8").write(html)
print("wrote", len(html), "bytes")
