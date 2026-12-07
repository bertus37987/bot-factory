"""Browser contract checks for the preview gallery.

Run by tests/gallery_e2e.test.ts, which starts the dev server and passes its address in
GALLERY_BASE_URL. Prints one JSON object on the last line; any entry in "failures" fails
the suite.

The checks deliberately avoid class names and test ids owned by the shell components.
They drive the interface the way a person does: keyboard shortcuts, the URL, and text that
is actually on screen. A check that depends on a component's private markup breaks every
time that component is restyled, which teaches nothing about the product.
"""

import json
import os
import sys
import traceback

from playwright.sync_api import sync_playwright

BASE = os.environ.get("GALLERY_BASE_URL", "").rstrip("/")
OUT = os.environ.get("GALLERY_OUTPUT_DIR", "")

result = {"ok": False, "failures": [], "checks": {}, "console": []}


def fail(message):
    result["failures"].append(message)


def check(name, condition, detail=""):
    result["checks"][name] = bool(condition)
    if not condition:
        fail(f"{name}{(': ' + detail) if detail else ''}")
    return condition


def frame_for(page, needle):
    for frame in page.frames:
        if needle in (frame.url or ""):
            return frame
    return None


def status_count(page):
    text = page.locator('[data-testid="status-count"]').inner_text()
    filtered, _, total = text.partition("/")
    return int(filtered.strip()), int(total.split(" ")[0].strip())


def main():
    if not BASE:
        print(json.dumps({"ok": False, "failures": ["GALLERY_BASE_URL is not set"], "checks": {}}))
        return 1

    os.makedirs(OUT, exist_ok=True)

    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        page.on("console", lambda m: result["console"].append(f"{m.type}: {m.text}") if m.type == "error" else None)
        page.on("pageerror", lambda e: fail(f"pageerror: {e}"))

        # 1. Shell boots and shows the whole manifest.
        page.goto(BASE + "/#/p/atoms/Buttons", wait_until="networkidle")
        page.wait_for_timeout(1200)
        filtered, total = status_count(page)
        check("manifest_has_previews", total >= 5, f"total={total}")
        check("search_starts_unfiltered", filtered == total, f"{filtered}/{total}")

        # 2. Deep link selects the named preview and renders it in its own document.
        frame = frame_for(page, "frame.html")
        check("deep_link_has_frame", frame is not None)
        if frame is not None:
            check("deep_link_id", "id=atoms%2FButtons" in frame.url or "id=atoms/Buttons" in frame.url, frame.url)
            check("deep_link_rendered_content", frame.locator("button").count() >= 3)
            check("deep_link_kind", frame.evaluate("document.documentElement.dataset.kind") == "element")
        check("deep_link_hash", page.evaluate("location.hash").endswith("atoms/Buttons"), page.evaluate("location.hash"))

        page.screenshot(path=os.path.join(OUT, "01_shell_dark.png"))

        # 3. Theme change reaches the frame WITHOUT reloading it.
        if frame is not None:
            frame.evaluate("window.__galleryMarker = 'alive'")
        page.keyboard.press("d")
        page.wait_for_timeout(700)
        check("theme_attr_flips", page.evaluate("document.documentElement.dataset.theme") == "light")
        frame = frame_for(page, "frame.html")
        if frame is not None:
            marker = frame.evaluate("window.__galleryMarker || null")
            check("theme_reaches_frame_without_reload", marker == "alive", f"marker={marker}")
            check("frame_theme_attr", frame.evaluate("document.documentElement.dataset.theme") == "light")
        page.screenshot(path=os.path.join(OUT, "02_shell_light.png"))
        page.keyboard.press("d")
        page.wait_for_timeout(400)

        # 4. Grid mode exists, mounts frames, and stays under the concurrency cap.
        page.keyboard.press("g")
        page.wait_for_timeout(1800)
        iframes = page.locator("iframe").count()
        check("grid_mounts_frames", iframes >= 2, f"iframes={iframes}")
        check("grid_respects_cap", iframes <= 40, f"iframes={iframes}")
        page.screenshot(path=os.path.join(OUT, "03_grid.png"), full_page=False)

        # 4b. The regression path: a search with no matches unmounts the scroll container,
        # then clearing it mounts a new one. Frames must start mounting again, which only
        # happens if the intersection observer follows the new root.
        page.keyboard.press("/")
        page.keyboard.type("zzz-no-such-preview")
        page.wait_for_timeout(800)
        check("grid_empty_when_no_match", page.locator("iframe").count() == 0, f"iframes={page.locator('iframe').count()}")
        page.keyboard.press("Control+a")
        page.keyboard.press("Backspace")
        page.wait_for_timeout(1500)
        refilled = page.locator("iframe").count()
        check("grid_refills_after_empty", refilled >= 2, f"iframes={refilled}")
        page.keyboard.press("Escape")
        page.locator("body").click(position={"x": 5, "y": 5})
        page.wait_for_timeout(300)

        page.keyboard.press("g")
        page.wait_for_timeout(600)

        # 5. Search narrows the list.
        page.keyboard.press("/")
        page.keyboard.type("atoms")
        page.wait_for_timeout(500)
        filtered, total_after = status_count(page)
        check("search_narrows", filtered < total_after, f"{filtered}/{total_after}")
        page.keyboard.press("Escape")
        page.locator("body").click(position={"x": 5, "y": 5})
        page.wait_for_timeout(300)

        # 6. Keyboard navigation moves the selection.
        page.keyboard.press("j")
        page.wait_for_timeout(500)
        moved_hash = page.evaluate("location.hash")
        check("keyboard_moves_selection", moved_hash.startswith("#/p/"), moved_hash)

        # 7a. A page-kind preview owns the whole frame: it fills the viewport, not a centred box.
        page.goto(BASE + "/frame.html?id=pages/StudioPage&theme=dark", wait_until="networkidle")
        page.wait_for_timeout(500)
        check("page_kind", page.evaluate("document.documentElement.dataset.kind") == "page")
        check(
            "page_mode_fills_viewport",
            page.evaluate("document.getElementById('root').getBoundingClientRect().height >= window.innerHeight - 1"),
            page.evaluate("document.getElementById('root').getBoundingClientRect().height"),
        )
        page.screenshot(path=os.path.join(OUT, "04_frame_page.png"))

        # 7b. Content taller than the frame must be reachable, either by the document or by a
        # scroll container inside it. TallPage is the fixture built to be longer than a screen.
        page.goto(BASE + "/frame.html?id=edge-cases/TallPage&theme=dark", wait_until="networkidle")
        page.wait_for_timeout(500)
        check(
            "tall_page_scrolls_somewhere",
            page.evaluate(
                "document.documentElement.scrollHeight > window.innerHeight + 40"
                " || [...document.querySelectorAll('*')].some((el) => el.scrollHeight > el.clientHeight + 40)"
            ),
        )
        page.screenshot(path=os.path.join(OUT, "04b_frame_tall.png"))

        # 8. An unknown id must fail visibly, not blank.
        page.goto(BASE + "/frame.html?id=does/not/exist&theme=dark", wait_until="networkidle")
        page.wait_for_timeout(400)
        check("unknown_id_visible_failure", page.locator(".frame-failure").count() == 1)
        page.screenshot(path=os.path.join(OUT, "05_frame_failure.png"))

        # 9. A mistyped frame path must 404, not silently boot the shell inside a frame.
        # Probed on its own page: the expected 404 logs a console error, and this check must
        # not be blamed on the shell.
        probe_page = browser.new_page()
        response = probe_page.goto(BASE + "/frame-typo.html", wait_until="domcontentloaded")
        typo_status = response.status if response else "none"
        typo_title = probe_page.title()
        probe_page.close()
        check("typo_path_is_not_the_shell", typo_status == 404, f"status={typo_status}")
        check("typo_path_is_not_the_shell_title", "Bot Factory Gallery" not in typo_title, typo_title)

        # 10. Layout holds at a narrow window.
        page.set_viewport_size({"width": 1024, "height": 768})
        page.goto(BASE + "/#/p/atoms/Buttons", wait_until="networkidle")
        page.wait_for_timeout(900)
        check(
            "no_horizontal_overflow_1024",
            page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1"),
            page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"),
        )
        page.screenshot(path=os.path.join(OUT, "06_shell_1024.png"))

        page.set_viewport_size({"width": 1440, "height": 900})
        page.wait_for_timeout(400)
        check(
            "no_horizontal_overflow_1440",
            page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1"),
        )

        browser.close()

    check("no_console_errors", len(result["console"]) == 0, "; ".join(result["console"][:3]))
    result["ok"] = len(result["failures"]) == 0
    return 0


try:
    code = main()
except Exception:
    result["failures"].append(traceback.format_exc(limit=3))
    result["ok"] = False
    code = 1

print(json.dumps(result, ensure_ascii=False))
sys.exit(code)
