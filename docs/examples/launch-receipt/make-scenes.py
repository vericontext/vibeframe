"""Write the scene fragments in compositions/ from film-data.json.

Every number on screen comes from film-data.json, which was assembled from
the saved dry runs (`vibe build ... --dry-run --json`) and from
`vibe take list --project launch --json` and `vibe take log --project launch --json`.
Run from anywhere: python3 make-scenes.py
"""
import json, os, html

ROOT = os.path.dirname(os.path.abspath(__file__))
D = json.load(open(os.path.join(ROOT, "film-data.json")))
OUT = os.path.join(ROOT, "compositions")
os.makedirs(OUT, exist_ok=True)

GROUND, PAPER, MUTED, ACCENT, RED, GREEN = "#0D0B09", "#F3ECE2", "#9C9389", "#F0A04B", "#F0524F", "#4CC38A"
MONO = 'ui-monospace, "SF Mono", Menlo, monospace'
GSAP = '<script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script>'
CEIL = D["ceiling"]

def esc(s): return html.escape(str(s), quote=True)
def money(v, places=2): return f"${v:.{places}f}"

def shell(sid, dur, style, body, script, media=""):
    cid = f"scene-{sid}"
    return f'''<template id="{cid}-template">
  <div id="{cid}-root" data-composition-id="{cid}" data-start="0" data-duration="{dur}" data-width="1920" data-height="1080">
    <style>
      #{cid}-root {{ position: relative; width: 1920px; height: 1080px; background: {GROUND}; overflow: hidden; font-family: Inter, sans-serif; color: {PAPER}; }}
      #{cid}-root .clip {{ position: absolute; inset: 0; }}
      #{cid}-root .mono {{ font-family: {MONO}; }}
{style}
    </style>
{media}{body}
    {GSAP}
    <script>
      window.__timelines = window.__timelines || {{}};
      (function () {{
        const tl = gsap.timeline({{ paused: true }});
{script}
        tl.set("#{sid}-anchor", {{ opacity: 1 }}, {dur} - 0.001);
        window.__timelines["{cid}"] = tl;
      }})();
    </script>
  </div>
</template>
'''

def backdrop(sid, image, dur):
    """A dimmed still of the set behind a text scene, drifting slowly (media layer only)."""
    media = f'''    <img id="{sid}-bg" class="bgimg" src="{image}" alt="">\n'''
    style = f'''      #scene-{sid}-root .bgimg {{ position: absolute; inset: -2%; width: 104%; height: 104%; object-fit: cover; filter: brightness(0.42) saturate(0.9); }}'''
    script = f"        tl.fromTo('#{sid}-bg', {{ scale: 1.0 }}, {{ scale: 1.06, duration: {dur}, ease: 'none' }}, 0);\n"
    return media, style, script

ANCHOR = lambda sid: f'      <div id="{sid}-anchor" style="position:absolute;width:1px;height:1px;opacity:1"></div>'

# 1. The ask -----------------------------------------------------------------
def ask():
    words = "Make a short launch film for VibeFrame.".split(" ")
    spans = " ".join(f'<span class="w" id="ask-w{i}">{esc(w)}</span>' for i, w in enumerate(words))
    style = f'''      #ask-card {{ position: absolute; left: 50%; top: 50%; width: 1240px; transform: translate(-50%, -50%); padding: 64px 72px; border: 1px solid #2A2520; border-radius: 20px; background: #15120F; }}
      #ask-eyebrow {{ font-size: 22px; letter-spacing: 0.18em; text-transform: uppercase; color: {MUTED}; margin-bottom: 28px; }}
      #ask-line {{ font-size: 64px; font-weight: 600; line-height: 1.2; }}
      #ask-flag {{ margin-top: 36px; font-size: 52px; color: {MUTED}; }}
      #ask-flag b {{ font-weight: 600; }}
      #ask-card {{ background: rgba(21,18,15,0.82); }}'''
    body = f'''    <div class="clip" id="ask-clip" data-start="0" data-duration="4" data-track-index="0">
      <div id="ask-card">
        <div id="ask-eyebrow">The ask</div>
        <div id="ask-line">{spans}</div>
        <div id="ask-flag" class="mono">Stay under <b id="ask-cap">--max-cost 5</b></div>
      </div>
{ANCHOR("ask")}
    </div>'''
    bm, bs, bscript = backdrop("ask", "assets/keyframe-slate.png", 4)
    style += "\n" + bs
    script = bscript + "        tl.from('#ask-card', { autoAlpha: 0, y: 16, duration: 0.4, ease: 'power2.out' }, 0);\n"
    for i in range(len(words)):
        script += f"        tl.from('#ask-w{i}', {{ autoAlpha: 0, duration: 0.12 }}, {0.35 + i * 0.16:.2f});\n"
    t = 0.35 + len(words) * 0.16 + 0.15
    script += f"        tl.from('#ask-flag', {{ autoAlpha: 0, duration: 0.3 }}, {t:.2f});\n"
    script += f"        tl.to('#ask-cap', {{ color: '{ACCENT}', duration: 0.35 }}, {t + 0.5:.2f});\n"
    return shell("ask", 4, style, body, script, bm)

# 2. The price ---------------------------------------------------------------
def price():
    r = D["refused"]
    style = f'''      .price-card {{ position: absolute; left: 50%; top: 50%; width: 1360px; transform: translate(-50%, -50%); padding: 56px 64px; border: 1px solid #2A2520; border-radius: 20px; background: rgba(21,18,15,0.84); }}
      .price-eyebrow {{ font-size: 22px; letter-spacing: 0.18em; text-transform: uppercase; color: {MUTED}; margin-bottom: 24px; }}
      .price-cmd {{ font-size: 30px; color: {MUTED}; margin-bottom: 28px; }}
      .price-json {{ font-size: 34px; line-height: 1.55; }}
      .price-json .k {{ color: {MUTED}; }}
      #price-code, #price-err {{ color: {RED}; }}
      #price-ok {{ font-size: 58px; font-weight: 600; color: {GREEN}; }}
      #price-under {{ margin-top: 18px; font-size: 30px; color: {MUTED}; }}
      #price-b {{ opacity: 0; visibility: hidden; }}'''
    body = f'''    <div class="clip" id="price-clip" data-start="0" data-duration="4" data-track-index="0">
      <div class="price-card" id="price-a">
        <div class="price-eyebrow">The price, before any spend</div>
        <div class="price-cmd mono">$ vibe build launch --video-provider seedance --dry-run --max-cost 5</div>
        <div class="price-json mono"><span class="k">"code":</span> <span id="price-code">"{esc(r["code"])}"</span></div>
        <div class="price-json mono"><span class="k">"error":</span> <span id="price-err">"{esc(r["error"])}"</span></div>
      </div>
      <div class="price-card" id="price-b">
        <div class="price-eyebrow">So: draft every shot first</div>
        <div class="price-cmd mono">$ vibe build launch --tier draft --dry-run --max-cost 5</div>
        <div id="price-ok" class="mono">Estimated cost {money(D["draftEstimate"])}</div>
        <div id="price-under">Under the {money(CEIL)} ceiling. Nothing has been spent yet.</div>
      </div>
{ANCHOR("price")}
    </div>'''
    bm, bs, bscript = backdrop("price", "assets/keyframe-dolly.png", 4)
    style += "\n" + bs
    script = bscript + f'''        tl.from('#price-a', {{ autoAlpha: 0, y: 16, duration: 0.4, ease: 'power2.out' }}, 0);
        tl.fromTo('#price-code', {{ opacity: 1 }}, {{ opacity: 0.35, duration: 0.18, yoyo: true, repeat: 1 }}, 0.9);
        tl.to('#price-a', {{ autoAlpha: 0, duration: 0.3 }}, 2.1);
        tl.to('#price-b', {{ autoAlpha: 1, duration: 0.35 }}, 2.25);
'''
    return shell("price", 4, style, body, script, bm)

# 3-6. Shots -----------------------------------------------------------------
def shot(i, s, before):
    sid, dur = s["beat"], 5
    after = before + s["usd"]
    pct = lambda v: f"{min(v / CEIL, 1) * 100:.2f}%"
    style = f'''      #{sid}-video {{ position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }}
      #{sid}-shade {{ position: absolute; left: 0; right: 0; bottom: 0; height: 300px; background: linear-gradient(to top, rgba(13,11,9,0.88), rgba(13,11,9,0)); }}
      #{sid}-label {{ position: absolute; left: 72px; bottom: 132px; padding: 20px 26px; border-radius: 14px; background: rgba(13,11,9,0.72); border: 1px solid rgba(243,236,226,0.14); }}
      #{sid}-label .n {{ font-size: 20px; letter-spacing: 0.16em; text-transform: uppercase; color: {MUTED}; }}
      #{sid}-label .m {{ margin-top: 8px; font-size: 28px; }}
      #{sid}-label .t {{ margin-top: 6px; font-size: 22px; color: {MUTED}; }}
      #{sid}-label .c {{ margin-top: 10px; font-size: 40px; font-weight: 600; color: {ACCENT}; }}
      #{sid}-bar {{ position: absolute; left: 72px; right: 72px; bottom: 64px; height: 14px; border-radius: 7px; background: rgba(243,236,226,0.16); }}
      #{sid}-fill {{ position: absolute; left: 0; top: 0; bottom: 0; width: {pct(before)}; border-radius: 7px; background: {ACCENT}; }}
      #{sid}-cap {{ position: absolute; right: -2px; top: -10px; bottom: -10px; width: 3px; background: {PAPER}; }}
      #{sid}-spent {{ position: absolute; left: 72px; bottom: 88px; font-size: 26px; color: {PAPER}; }}
      #{sid}-ceil {{ position: absolute; right: 72px; bottom: 88px; font-size: 22px; color: {MUTED}; }}'''
    extra_body, extra_style, extra_script, extra_media = "", "", "", ""
    if sid == "takes":
        drafts = D["takesDrafts"]
        # Three tiles 568 px wide (1776 px across, 32 px gaps) from x=72, y=270; video 568x319.5.
        X = [72 + k * (568 + 32) for k in range(3)]
        tiles = []
        for j, d in enumerate(drafts):
            tiles.append(f'''          <div class="tile" id="takes-d{j}" style="left:{X[j]}px"><div class="cap mono">draft {j+1} &middot; 1.5 Lite 480p &middot; {money(d["usd"])}</div></div>''')
            extra_media += f'''    <video id="takes-dv{j}" class="clip tilevid" src="media/takes-draft-{j+1}.mp4" data-start="0" data-duration="5" data-track-index="{2 + j}" data-media-start="0" muted playsinline style="left:{X[j] + 3}px"></video>\n'''
        tiles.append(f'''          <div class="tile pick" id="takes-df" style="left:{X[2]}px"><div class="cap mono">final &middot; 1.5 720p &middot; {money(s["usd"])}</div></div>''')
        extra_media = f'''    <div id="takes-plate"></div>\n''' + extra_media
        extra_media += f'''    <video id="takes-dv2" class="clip tilevid" src="media/takes-final.mp4" data-start="0" data-duration="5" data-track-index="4" data-media-start="0" muted playsinline style="left:{X[2] + 3}px"></video>\n'''
        extra_body = f'''        <div id="takes-split">
          <div id="takes-split-title">Two cheap drafts to check the prompt, then one final</div>
          <div id="takes-row">
{chr(10).join(tiles)}
          </div>
        </div>'''
        extra_style = f'''      #takes-split {{ position: absolute; inset: 0; }}
      #takes-overlay {{ z-index: 4; }}
      #takes-split-title {{ position: absolute; left: 0; right: 0; top: 150px; text-align: center; font-size: 40px; font-weight: 600; }}
      #takes-row .tile {{ position: absolute; top: 270px; width: 568px; height: 386px; border: 3px solid rgba(243,236,226,0.12); border-radius: 14px; overflow: hidden; box-sizing: border-box; }}
      #takes-row .tile .cap {{ position: absolute; left: 0; right: 0; bottom: 0; padding: 14px 18px; font-size: 22px; color: {MUTED}; background: #15120F; }}
      #scene-takes-root .tilevid {{ inset: auto; position: absolute; top: 273px; width: 562px; height: 316px; object-fit: cover; z-index: 3; opacity: 0; visibility: hidden; }}
      #takes-plate {{ position: absolute; inset: 0; background: {GROUND}; z-index: 2; opacity: 0; visibility: hidden; }}
      #takes-split {{ opacity: 0; visibility: hidden; }}
      #takes-row .pick {{ border-color: {GREEN}; }}
      #takes-row .pick .cap {{ color: {GREEN}; }}'''
        extra_script = '''        tl.to(['#takes-plate', '#takes-split', '#takes-dv0', '#takes-dv1', '#takes-dv2'], { autoAlpha: 1, duration: 0.25 }, 1.7);
        tl.to(['#takes-d0', '#takes-d1', '#takes-dv0', '#takes-dv1'], { opacity: 0.45, duration: 0.4 }, 2.6);
        tl.to(['#takes-plate', '#takes-split', '#takes-dv0', '#takes-dv1', '#takes-dv2'], { autoAlpha: 0, duration: 0.25 }, 3.7);
'''
    media = f'''    <video id="{sid}-video" class="clip" src="assets/video-{sid}.mp4" data-start="0" data-duration="{dur}" data-track-index="0" data-media-start="0" muted playsinline></video>
{extra_media}'''
    body = f'''    <div class="clip" id="{sid}-overlay" data-start="0" data-duration="{dur}" data-track-index="1">
      <div id="{sid}-shade"></div>
      <div id="{sid}-label">
        <div class="n">Shot {i} of 4 &middot; final take</div>
        <div class="m mono">{esc(s["model"])} &middot; 720p</div>
        <div class="t mono">{esc(s["take"])}</div>
        <div class="c mono">{money(s["usd"])}</div>
      </div>
      <div id="{sid}-spent" class="mono">spent <span id="{sid}-num">{money(before)}</span></div>
      <div id="{sid}-ceil" class="mono">ceiling {money(CEIL)}</div>
      <div id="{sid}-bar"><div id="{sid}-fill"></div><div id="{sid}-cap"></div></div>
{extra_body}
{ANCHOR(sid)}
    </div>'''
    script = f'''        tl.from('#{sid}-label', {{ autoAlpha: 0, y: 12, duration: 0.45, ease: 'power2.out' }}, 0.3);
        tl.to('#{sid}-fill', {{ width: '{pct(after)}', duration: 1.0, ease: 'power2.out' }}, 0.8);
        const n{i} = {{ v: {before} }};
        tl.to(n{i}, {{ v: {after}, duration: 1.0, ease: 'power2.out', onUpdate: function () {{ document.getElementById('{sid}-num').textContent = '$' + n{i}.v.toFixed(2); }} }}, 0.8);
{extra_script}'''
    return shell(sid, dur, style + "\n" + extra_style, body, script, media), after

# 7. The receipt -------------------------------------------------------------
def receipt():
    log = D["log"]
    kinds = {k["key"]: k for k in log["byKind"]}
    lines = [
        ("Stills (Gemini)", kinds["image"]["takes"], D["stillsUsd"], "estimate"),
        ("Drafts (Grok 1.5 Lite)", 8, D["draftsUsd"], "billed"),
        ("Finals (Grok 1.5)", 4, round(sum(s["usd"] for s in D["shots"]), 3), "billed"),
        ("Music (ElevenLabs)", kinds["audio"]["takes"], kinds["audio"]["usd"], "metered"),
    ]
    assert abs(sum(l[2] for l in lines) - log["totalUsd"]) < 1e-9, "receipt lines must add up to the take log total"
    assert sum(l[1] for l in lines) == log["takes"]
    rows = "\n".join(f'''          <div class="row" id="rc-r{j}"><span class="what">{esc(a)}</span><span class="n">{b}</span><span class="usd">{money(c, 3)}</span><span class="basis">{d}</span></div>''' for j, (a, b, c, d) in enumerate(lines))
    style = f'''      #rc-paper {{ position: absolute; left: 50%; top: 70px; width: 980px; transform: translateX(-50%); padding: 44px 56px 40px; background: {PAPER}; color: #1A1612; border-radius: 6px; font-family: {MONO}; }}
      #rc-head {{ font-size: 24px; letter-spacing: 0.18em; text-transform: uppercase; text-align: center; padding-bottom: 18px; border-bottom: 2px dashed #B8AFA3; }}
      #rc-paper .row {{ display: grid; grid-template-columns: 1fr 70px 150px 130px; font-size: 26px; padding: 12px 0; }}
      #rc-paper .row .n, #rc-paper .row .usd {{ text-align: right; }}
      #rc-paper .row .basis {{ text-align: right; color: #7A7168; font-size: 20px; padding-top: 4px; }}
      #rc-total {{ display: grid; grid-template-columns: 1fr 70px 150px 130px; font-size: 32px; font-weight: 700; padding-top: 16px; border-top: 2px dashed #B8AFA3; }}
      #rc-total .n, #rc-total .usd {{ text-align: right; }}
      #rc-ceiling {{ margin-top: 10px; display: flex; justify-content: space-between; font-size: 24px; color: #2F7A55; }}
      #rc-src {{ margin-top: 18px; font-size: 18px; color: #7A7168; text-align: center; }}
      #rc-brand {{ position: absolute; left: 0; right: 0; bottom: 70px; text-align: center; }}
      #rc-name {{ font-size: 64px; font-weight: 700; color: {PAPER}; }}
      #rc-line {{ margin-top: 8px; font-size: 30px; color: {MUTED}; }}
      #rc-url {{ margin-top: 10px; font-size: 26px; color: {ACCENT}; }}'''
    body = f'''    <div class="clip" id="receipt-clip" data-start="0" data-duration="6" data-track-index="0">
      <div id="rc-paper">
        <div id="rc-head">VibeFrame receipt &middot; launch/</div>
{rows}
        <div id="rc-total"><span>Total</span><span class="n">{log["takes"]}</span><span class="usd">{money(log["totalUsd"], 3)}</span><span></span></div>
        <div id="rc-ceiling"><span>Ceiling {money(CEIL)}</span><span>{money(CEIL - log["totalUsd"], 3)} under</span></div>
        <div id="rc-src">from vibe take log --project launch</div>
      </div>
      <div id="rc-brand">
        <div id="rc-name">VibeFrame</div>
        <div id="rc-line">The media execution engine for humans and agents.</div>
        <div id="rc-url" class="mono">vibeframe.ai</div>
      </div>
{ANCHOR("receipt")}
    </div>'''
    bm, bs, bscript = backdrop("receipt", "assets/keyframe-premiere.png", 6)
    style += "\n" + bs
    script = bscript + "        tl.from('#rc-paper', { autoAlpha: 0, y: -24, duration: 0.45, ease: 'power2.out' }, 0);\n"
    script += "        tl.from('#rc-head', { autoAlpha: 0, duration: 0.25 }, 0.3);\n"
    for j in range(len(lines)):
        script += f"        tl.from('#rc-r{j}', {{ autoAlpha: 0, duration: 0.2 }}, {0.6 + j * 0.32:.2f});\n"
    t = 0.6 + len(lines) * 0.32
    script += f"        tl.from('#rc-total', {{ autoAlpha: 0, duration: 0.3 }}, {t:.2f});\n"
    script += f"        tl.from('#rc-ceiling', {{ autoAlpha: 0, duration: 0.3 }}, {t + 0.35:.2f});\n"
    script += f"        tl.from('#rc-src', {{ autoAlpha: 0, duration: 0.3 }}, {t + 0.6:.2f});\n"
    script += f"        tl.from('#rc-brand', {{ autoAlpha: 0, y: 12, duration: 0.5, ease: 'power2.out' }}, {t + 1.0:.2f});\n"
    return shell("receipt", 6, style, body, script, bm)

files = {"ask": ask(), "price": price()}
spent = D["stillsUsd"] + D["draftsUsd"]
for i, s in enumerate(D["shots"], 1):
    files[s["beat"]], spent = shot(i, s, spent)
files["receipt"] = receipt()
for sid, text in files.items():
    open(os.path.join(OUT, f"scene-{sid}.html"), "w").write(text)
    print("wrote", sid)
print("spent after the last shot:", round(spent, 3))
