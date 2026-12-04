import json
import os
import sys
from playwright.sync_api import expect, sync_playwright


SOLAR_PLANETS = {
    "saturn",
    "venus",
    "mars",
    "earth",
    "jupiter",
    "neptune",
    "uranus",
    "mercury",
}


def require_env(name: str) -> str:
    val = os.environ.get(name, "").strip()
    if not val:
        raise RuntimeError(f"Missing required environment variable: {name}")
    return val


def capture_studio(page, name):
    if directory := os.environ.get("BF_UI_CAPTURE_DIR"):
        page.screenshot(path=os.path.join(directory, f"{name}.png"), animations="disabled")


def hex_color_to_rgb_assertion(hex_color: str) -> str:
    value = hex_color.strip().lstrip("#")
    if len(value) != 6:
        raise AssertionError(f"Expected 6-digit hex color token, got {hex_color!r}")
    r, g, b = (int(value[i : i + 2], 16) for i in (0, 2, 4))
    return f"rgb({r}, {g}, {b})"


def toggle_theme(page) -> None:
    direct_btn = page.locator('[data-testid="theme-toggle-btn"]')
    if direct_btn.count() > 0:
        direct_btn.click()
        return
    current = page.locator("html").get_attribute("data-theme") or "vanta"
    target_label = "Hell" if current == "vanta" else "Dunkel"
    page.locator('[data-testid="rail-settings-btn"]').click()
    dialog = page.get_by_role("dialog", name="Einstellungen & Anbieter")
    expect(dialog).to_be_visible()
    dialog.get_by_role("button", name=target_label, exact=True).click()
    dialog.get_by_role("button", name="Einstellungen schließen").click()
    expect(dialog).to_have_count(0)


def open_rail_tool(page, label: str) -> None:
    page.locator('[data-testid="rail-tools-btn"]').click()
    menu = page.locator('.rail-tools-menu[role="menu"]')
    expect(menu).to_be_visible()
    menu.get_by_role("menuitem", name=label).click()


def open_browser_quick_item(browser_shell, label: str) -> None:
    add_btn = browser_shell.get_by_role("button", name="Open new browser tab")
    add_btn.click()
    pop = browser_shell.locator('[aria-label="Quick Open"]')
    expect(pop).to_be_visible()
    pop.locator("button.iab-quickitem", has_text=label).first.click()


def assert_topology_b_glass_restraint(page, context_label: str) -> None:
    glass_els = page.evaluate(
        """() => {
            const out = [];
            for (const el of document.querySelectorAll('*')) {
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;
                const bf = style.backdropFilter || style.webkitBackdropFilter || 'none';
                if (bf && bf !== 'none') {
                    const r = el.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) {
                        out.push({
                            tag: el.tagName,
                            className: String(el.className || ''),
                            backdropFilter: bf,
                        });
                    }
                }
            }
            return out;
        }"""
    )
    if len(glass_els) > 3:
        raise AssertionError(
            f"Topology B glass restraint violated in {context_label}: expected <= 3 backdrop-filter elements, got {len(glass_els)}: {glass_els}"
        )


def assert_zero_purple_neon(page) -> None:
    purple_hits = page.evaluate(
        """() => {
            const forbidden = [
                '124, 58, 237',
                '139, 92, 246',
                '168, 85, 247',
                '147, 51, 234',
                '192, 132, 252',
                '167, 139, 250',
            ];
            const hits = [];
            for (const el of document.querySelectorAll('*')) {
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                const hay = [
                    style.color,
                    style.backgroundColor,
                    style.borderColor,
                    style.boxShadow,
                    style.stroke,
                    style.fill,
                ].join(' | ');
                for (const rgb of forbidden) {
                    if (hay.includes(rgb)) {
                        hits.push({
                            tag: el.tagName,
                            className: String(el.className || ''),
                            rgb,
                        });
                        break;
                    }
                }
            }
            return hits.slice(0, 10);
        }"""
    )
    if purple_hits:
        raise AssertionError(f"Forbidden purple neon colors detected: {purple_hits}")


def assert_planet_avatars_and_images_healthy(
    page,
    *,
    require_planet: bool = True,
    require_cluster: bool = False,
) -> None:
    if require_planet:
        planets = page.locator(".planet-avatar-wrap")
        if planets.count() == 0:
            raise AssertionError("Expected at least one Solar System .planet-avatar-wrap element")
        expect(planets.first).to_be_visible()

    if require_cluster:
        clusters = page.locator(".planet-cluster")
        if clusters.count() == 0:
            raise AssertionError("Expected at least one .planet-cluster element")
        expect(clusters.first).to_be_visible()

    planet_audit = page.evaluate(
        """() => {
            const validPlanets = new Set(['saturn', 'venus', 'mars', 'earth', 'jupiter', 'neptune', 'uranus', 'mercury']);
            const bad = [];
            let visibleCount = 0;
            for (const el of document.querySelectorAll('.planet-avatar-wrap')) {
                const style = window.getComputedStyle(el);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                const r = el.getBoundingClientRect();
                if (r.width === 0 && r.height === 0) continue;
                visibleCount += 1;
                const kind = el.getAttribute('data-planet') || '';
                const hasSvg = Boolean(el.querySelector('svg.planet-avatar-svg'));
                const hasEyes = Boolean(el.querySelector('.planet-eyes'));
                const hasPupils = Boolean(el.querySelector('.planet-pupils circle'));
                if (!validPlanets.has(kind) || !hasSvg || !hasEyes || !hasPupils || r.width < 17.5 || r.height < 17.5) {
                    bad.push({ kind, hasSvg, hasEyes, hasPupils, width: r.width, height: r.height });
                }
            }
            return { visibleCount, bad };
        }"""
    )
    if require_planet and planet_audit["visibleCount"] == 0:
        raise AssertionError("Expected at least one visible Solar System PlanetAvatar")
    if planet_audit["bad"]:
        raise AssertionError(f"Invalid or eyeless PlanetAvatar elements detected: {planet_audit['bad']}")

    broken = page.evaluate(
        """() => {
            const out = [];
            for (const img of document.querySelectorAll('img')) {
                const style = window.getComputedStyle(img);
                if (style.display === 'none' || style.visibility === 'hidden') continue;
                if (!img.complete || img.naturalWidth <= 0) {
                    out.push({
                        src: img.getAttribute('src') || '',
                        className: img.className || '',
                        complete: img.complete,
                        naturalWidth: img.naturalWidth,
                    });
                }
            }
            return out;
        }"""
    )
    if broken:
        raise AssertionError(f"Broken <img> elements detected: {broken}")


def check_team_inbox(page, sidebar, capture_dir, steer_outbox, held_acks):
    bots = page.locator(".bots-center-shell")
    bot_controls = page.locator('.bots-topbar [aria-label="Bot controls"]')
    team = page.get_by_role("button", name="Team wechseln:")
    composer = bots.locator("textarea.pc-input")
    first = "Playwright Smoke Project"
    second = "Studio Research"

    # Switch into Team-Chat view on the first project
    page.locator('[data-testid="rail-teams-btn"]').click()
    teams_view = page.locator('[data-testid="teams-view"]')
    expect(teams_view).to_be_visible()
    expect(teams_view.locator(".teams-title")).to_have_text("Engineering Teams")
    assert_planet_avatars_and_images_healthy(page, require_planet=True)
    teams_view.get_by_role("button", name="Team-Chat").click()
    expect(team).to_contain_text(first)
    expect(bots.locator('[data-testid="team-mention-bar"]')).to_be_visible()
    expect(bots.locator(".bots-routing-hint")).to_contain_text("@BotName")

    # Spawn 3 more members so team has 5 bots total (PM + Atlas + Vega + Nox + Iris)
    for bot_name in ("Vega", "Nox", "Iris"):
        bot_controls.locator('button[title="Neuen Bot im Projekt starten"]').click()
        spawn_dialog = page.get_by_role("dialog", name="Projekt-Bot starten")
        spawn_dialog.get_by_placeholder("e.g. Forge-2").fill(bot_name)
        spawn_dialog.get_by_role("button", name="Spawn Bot").click()
        expect(spawn_dialog).to_have_count(0)

    # Return to Group Chat from single-bot view if needed
    back_group = bot_controls.locator('button[title="Zurück zum Team-Chat"]')
    if back_group.count() > 0 and back_group.is_visible():
        back_group.click()
    expect(team).to_contain_text(first)
    expect(bots.locator('[data-testid="team-mention-bar"]')).to_be_visible()
    assert_planet_avatars_and_images_healthy(page, require_planet=True, require_cluster=True)

    composer.fill("Draft for the build team")

    # Toggle conversation drawer closed via Ctrl+B on desktop
    drawer_toggle = page.locator(".bots-topbar .drawer-toggle-btn")
    if sidebar.count() > 0:
        page.keyboard.press("Control+b")
        expect(sidebar).to_have_count(0)

    # Keyboard navigation on German TeamSwitcher
    team.press("Enter")
    search = page.get_by_role("combobox", name="Team suchen")
    expect(search).to_be_focused()
    search.press("Escape")
    expect(team).to_be_focused()

    # Create a second project via rail + button
    page.locator('[data-testid="rail-new-project-btn"]').click()
    modal = page.get_by_role("dialog", name="Neues Projekt anlegen")
    modal.get_by_placeholder("e.g. Payments API").fill(second)
    modal.get_by_role("button", name="Create Project").click()
    expect(modal).to_have_count(0)

    # Switch to Teams -> Team-Chat on the new project ("Studio Research")
    page.locator('[data-testid="rail-teams-btn"]').click()
    expect(page.locator('[data-testid="teams-view"]')).to_be_visible()
    page.locator('[data-testid="teams-view"]').get_by_role("button", name="Team-Chat").click()
    expect(team).to_contain_text(second)
    expect(composer).to_have_value("")
    expect(bot_controls.get_by_label("Ziel-Bot steuern").locator("option")).to_have_count(1)
    composer.fill("Draft for the research team")

    # Switch back to first project via TeamSwitcher keyboard
    team.click()
    search.fill("playwright")
    search.press("Enter")
    expect(team).to_be_focused()
    expect(team).to_contain_text(first)
    expect(composer).to_have_value("Draft for the build team")
    expect(bot_controls.get_by_label("Ziel-Bot steuern").locator("option", has_text="Atlas")).to_have_count(1)
    bot_controls.get_by_label("Ziel-Bot steuern").select_option(label="Atlas (idle)")

    page.locator(".bots-subview-tabs").get_by_role("button", name="Aufgaben").click()
    expect(bots.locator(".todo-board-row", has_text="Playwright V2 Animated Todo")).to_be_visible()

    team.click()
    search.fill("research")
    search.press("Enter")
    expect(bots.locator(".todo-board-row", has_text="Playwright V2 Animated Todo")).to_have_count(0)
    page.locator(".bots-subview-tabs").get_by_role("button", name="Team-Chat").click()
    expect(composer).to_have_value("Draft for the research team")
    expect(bot_controls.get_by_label("Ziel-Bot steuern").locator("option", has_text="Atlas")).to_have_count(0)
    assert not steer_outbox, "Team changes must not dispatch a steer"

    # Hard composer keyboard contract in Teams: plain Enter inserts newline without sending
    composer.fill("Multiline team check")
    composer.press("Enter")
    expect(composer).to_have_value("Multiline team check\n")
    assert not steer_outbox, "Plain Enter must insert newline without sending steer"

    composer.fill("Sentinel failed steer")
    composer.press("Control+Enter")
    expect(bots.get_by_text("Simulated send rejection")).to_be_visible()
    expect(composer).to_have_value("Sentinel failed steer")
    assert len(steer_outbox) == 1

    bots.get_by_role("button", name="ui-mockup.svg").click()
    # Topology B auto-collapses .side-drawer when browser opens at <1600px
    expect(sidebar).to_have_count(0)
    page.locator(".iab-image-toolbar").get_by_role("button", name="Add to Studio Research team").click()
    chips = bots.get_by_test_id("pc-attachments")
    expect(chips).to_contain_text("ui-mockup.svg")
    page.get_by_role("button", name="Close browser").click()

    composer.fill("Which findings should we include in the release brief?")
    composer.press("Control+Enter")
    expect(bots.locator(".bcs-bubble.human")).to_contain_text("release brief")
    expect(bots.get_by_test_id("pc-send-btn")).to_have_attribute("aria-busy", "true")
    expect(bots.get_by_test_id("pc-send-btn")).to_be_disabled()
    team.click()
    search.fill("playwright")
    search.press("Enter")
    expect(composer).to_have_value("Draft for the build team")
    expect(chips).to_have_count(0)
    assert len(held_acks) == 1
    socket, ack = held_acks.pop()
    socket.send(ack)
    team.click()
    search.fill("research")
    search.press("Enter")
    expect(composer).to_have_value("")
    expect(chips).to_have_count(0)
    expect(bots.locator(".bcs-bubble.bot").first).to_be_visible()
    trace = bots.locator(".bcs-trace-head").first
    expect(trace).to_be_visible()
    trace.click()
    expect(trace).to_have_attribute("aria-expanded", "true")
    trace.click()
    expect(trace).to_have_attribute("aria-expanded", "false")
    toasts = page.get_by_role("button", name="Dismiss notification")
    for _ in range(toasts.count()):
        toasts.first.click()
    if capture_dir:
        page.screenshot(path=os.path.join(capture_dir, "bots-team-chat-vanta.png"), animations="disabled")
    toggle_theme(page)
    expect(page.locator("html")).to_have_attribute("data-theme", "light")
    if capture_dir:
        page.screenshot(path=os.path.join(capture_dir, "bots-team-chat-light.png"), animations="disabled")
    toggle_theme(page)

    # 1024px tablet check: zero overflow, single-line Boards nav
    if sidebar.count() > 0:
        page.keyboard.press("Control+b")
    page.set_viewport_size({"width": 1024, "height": 768})
    expect(page.get_by_test_id("split-chat-toggle-btn")).to_have_count(0)
    expect(page.locator(".split-active")).to_have_count(0)
    expect(sidebar).to_have_count(0)
    assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
    team.click()
    expect(search).to_be_visible()
    if capture_dir:
        page.screenshot(path=os.path.join(capture_dir, "bots-team-switch-wide.png"), animations="disabled")
    search.press("Escape")

    # 390px mobile + reduced motion check
    page.emulate_media(reduced_motion="reduce")
    page.set_viewport_size({"width": 390, "height": 760})
    expect(page.locator(".split-active")).to_have_count(0)
    expect(page.get_by_test_id("split-chat-toggle-btn")).to_have_count(0)
    expect(team).to_be_visible()
    expect(composer).to_be_visible()
    expect(drawer_toggle).to_have_attribute("aria-expanded", "false")
    team.click()
    expect(search).to_be_visible()
    expect(page.locator(".bots-team-pop")).to_have_css("animation-name", "none")
    if capture_dir:
        page.screenshot(path=os.path.join(capture_dir, "bots-team-switch-mobile.png"), animations="disabled")
    search.press("Escape")
    if capture_dir:
        page.screenshot(path=os.path.join(capture_dir, "bots-team-chat-mobile.png"), animations="disabled")
    assert page.evaluate("document.documentElement.scrollWidth === innerWidth")

    drawer_toggle.click()
    expect(drawer_toggle).to_have_attribute("aria-expanded", "true")
    expect(sidebar).to_be_visible()
    drawer_toggle.click()
    expect(sidebar).to_have_count(0)

    composer.fill("Research notes\n" + "\n".join(f"Finding {i}: Check the implementation." for i in range(25)))
    composer.press("Control+Enter")
    expect(bots.locator(".bcs-bubble.human").last).to_contain_text("Finding 24")
    scroll = bots.locator(".bcs-viewport")
    scroll.evaluate("el => { el.scrollTop = 0; }")
    jump = bots.get_by_role("button", name="Jump to Latest")
    expect(jump).to_be_visible()
    composer.fill("New steer while reading older messages")
    composer.press("Control+Enter")
    expect(bots.locator(".bcs-bubble.human").last).to_contain_text("New steer while reading")
    assert scroll.evaluate("el => el.scrollTop < 56")
    jump.click()
    expect(jump).to_have_count(0)
    expect(scroll).to_be_focused()
    assert scroll.evaluate("el => el.scrollHeight - el.clientHeight - el.scrollTop < 56")


def main() -> int:
    base_url = require_env("BASE_URL").rstrip("/")
    token = require_env("TOKEN")
    project_root = require_env("PROJECT_ROOT")
    if not os.path.isdir(project_root):
        raise RuntimeError(f"PROJECT_ROOT does not exist: {project_root}")

    page_errors: list[str] = []
    console_errors: list[str] = []

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        page = context.new_page()
        page.set_default_timeout(12_000)
        steer_outbox = []
        held_acks = []
        held_main_reply = []
        defer_main_reply = True

        def route_commands(socket):
            server = socket.connect_to_server()
            hold_commands = set()

            def from_page(message):
                data = json.loads(message)
                payload = data.get("payload", {})
                cmd_type = payload.get("type")
                is_team_msg = cmd_type in ("steer.submit", "team_chat.send")
                msg_text = payload.get("text", "") if cmd_type == "team_chat.send" else payload.get("message", "")
                if is_team_msg:
                    steer_outbox.append(payload)
                if is_team_msg and msg_text == "Sentinel failed steer":
                    socket.send(
                        json.dumps(
                            {
                                "kind": "ack",
                                "commandId": payload["commandId"],
                                "ok": False,
                                "error": "Simulated send rejection",
                            }
                        )
                    )
                else:
                    if is_team_msg and "release brief" in msg_text:
                        hold_commands.add(payload["commandId"])
                    server.send(message)

            def from_server(message):
                data = json.loads(message)
                if data.get("kind") == "ack" and data.get("commandId") in hold_commands:
                    held_acks.append((socket, message))
                elif (
                    defer_main_reply
                    and data.get("topic") == "chat:meta"
                    and data.get("eventType") == "chat.message"
                    and data["data"].get("role") == "assistant"
                    and "Hello Main Agent, verify workspace status for Playwright." in data["data"]["content"]
                ):
                    held_main_reply.append((socket, message))
                elif defer_main_reply and len(held_main_reply) > 0 and data.get("topic") == "chat:meta":
                    # Preserve topic ordering while the assistant reply is held.
                    held_main_reply.append((socket, message))
                else:
                    socket.send(message)

            socket.on_message(from_page)
            server.on_message(from_server)

        page.route_web_socket("**/ws", route_commands)

        page.on("pageerror", lambda err: page_errors.append(f"pageerror: {err}"))
        page.on(
            "console",
            lambda msg: console_errors.append(f"console.error: {msg.text}")
            if msg.type == "error"
            else None,
        )

        # 1. Cookie redirect from /?token= to / and hydrated Ref 2/3 German 3-pane Studio shell
        page.goto(f"{base_url}/?token={token}", wait_until="domcontentloaded")
        page.wait_for_url(f"{base_url}/", timeout=10_000)

        shell = page.locator(".app-shell-v3")
        expect(shell).to_be_visible()

        # Slim ~48px icon-only rail with BF badge and German icon destinations
        rail = page.locator("nav.icon-rail")
        expect(rail).to_be_visible()
        expect(rail.locator(".rail-bf-badge")).to_have_text("BF")
        rail_box = rail.bounding_box()
        if not rail_box or not (44 <= rail_box["width"] <= 56):
            raise AssertionError(f"Expected slim 48px icon rail, got bounding box {rail_box}")
        for testid in (
            "rail-chat-btn",
            "rail-teams-btn",
            "rail-boards-btn",
            "rail-tools-btn",
            "rail-new-project-btn",
            "rail-settings-btn",
            "rail-profile-btn",
        ):
            expect(rail.locator(f'[data-testid="{testid}"]')).to_be_visible()

        # Clean conversation list drawer (search, Alle/Ungelesen, Hauptagent, footer)
        sidebar = page.locator(".side-drawer")
        expect(sidebar).to_be_visible()
        expect(sidebar.locator(".conv-search-input")).to_have_attribute("placeholder", "Suchen")
        expect(sidebar.get_by_role("tab", name="Alle")).to_be_visible()
        expect(sidebar.get_by_role("tab", name="Ungelesen")).to_be_visible()
        expect(sidebar.locator('[data-testid="conv-row-main"]')).to_contain_text("Hauptagent")
        expect(sidebar.locator(".conv-footer")).to_contain_text("Unterhaltung")

        expect(page.locator(".center-header")).to_contain_text("Hauptstudio")
        expect(page.locator(".hydration-shell")).to_have_count(0)
        expect(page.locator(".auth-gate-backdrop")).to_have_count(0)
        expect(page.locator(".ws-banner")).to_have_count(0)

        # 1b. Token-driven Dark (vanta) -> Light -> Vanta round-trip
        html_el = page.locator("html")
        backdrop_el = page.get_by_test_id("wallpaper-backdrop")
        chat_root_el = page.locator(".chat-root")
        expect(html_el).to_have_attribute("data-theme", "vanta")
        vanta_obsidian_bg = chat_root_el.evaluate("el => getComputedStyle(el).backgroundColor")
        vanta_black_bg = backdrop_el.evaluate("el => getComputedStyle(el).backgroundColor")
        vanta_thread_token = page.evaluate(
            "() => getComputedStyle(document.documentElement).getPropertyValue('--bg-thread').trim().toLowerCase()"
        )
        vanta_canvas_token = page.evaluate(
            "() => getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim().toLowerCase()"
        )
        expected_thread_rgb = hex_color_to_rgb_assertion(vanta_thread_token)
        expected_canvas_rgb = hex_color_to_rgb_assertion(vanta_canvas_token)
        if vanta_obsidian_bg != expected_thread_rgb:
            raise AssertionError(
                f"Expected Vanta thread canvas {vanta_thread_token} ({expected_thread_rgb}), got {vanta_obsidian_bg}"
            )
        if vanta_black_bg != expected_canvas_rgb:
            raise AssertionError(
                f"Expected Vanta backdrop {vanta_canvas_token} ({expected_canvas_rgb}), got {vanta_black_bg}"
            )
        assert_zero_purple_neon(page)
        assert_topology_b_glass_restraint(page, "Main Studio (vanta)")

        toggle_theme(page)
        expect(html_el).to_have_attribute("data-theme", "light")
        light_alabaster_bg = chat_root_el.evaluate("el => getComputedStyle(el).backgroundColor")
        light_elevated_token = page.evaluate(
            "() => getComputedStyle(document.documentElement).getPropertyValue('--bg-elevated').trim().toLowerCase()"
        )
        light_thread_token = page.evaluate(
            "() => getComputedStyle(document.documentElement).getPropertyValue('--bg-thread').trim().toLowerCase()"
        )
        expected_light_thread_rgb = hex_color_to_rgb_assertion(light_thread_token)
        if light_alabaster_bg != expected_light_thread_rgb:
            raise AssertionError(
                f"Expected Light thread canvas {light_thread_token} ({expected_light_thread_rgb}), got {light_alabaster_bg}"
            )
        hex_color_to_rgb_assertion(light_elevated_token)
        assert_zero_purple_neon(page)

        toggle_theme(page)
        expect(html_el).to_have_attribute("data-theme", "vanta")
        restored_bg = chat_root_el.evaluate("el => getComputedStyle(el).backgroundColor")
        restored_black = backdrop_el.evaluate("el => getComputedStyle(el).backgroundColor")
        if restored_bg != expected_thread_rgb or restored_black != expected_canvas_rgb:
            raise AssertionError(
                f"Expected restored Vanta theme ({expected_thread_rgb}/{expected_canvas_rgb}), got {restored_bg}/{restored_black}"
            )

        # 1c. Solar System PlanetAvatar SVGs with eyes + zero broken images
        assert_planet_avatars_and_images_healthy(page, require_planet=True)

        # 2. + Neues Projekt -> ProjectModal -> submit -> verify in conversation list
        page.locator('[data-testid="rail-new-project-btn"]').click()
        proj_dialog = page.get_by_role("dialog", name="Neues Projekt anlegen")
        expect(proj_dialog).to_be_visible()
        proj_dialog.get_by_placeholder("e.g. Payments API").fill("Playwright Smoke Project")
        seed_checkbox = proj_dialog.locator('input[type="checkbox"]')
        expect(seed_checkbox).to_be_checked()
        proj_dialog.get_by_role("button", name="Create Project").click()
        expect(proj_dialog).to_have_count(0)

        expect(sidebar).to_contain_text("Playwright Smoke Project")
        expect(page.locator(".center-header")).to_contain_text("Playwright Smoke Project")
        assert_planet_avatars_and_images_healthy(page, require_planet=True)

        # 3. Model target picker inside composer settings popover, Enter/Ctrl+Enter contract, live tool log + reload persistence + turn duration
        chat_pane = page.locator(".world-pane:not(.hidden)")
        more_btn = chat_pane.locator(".pc-more-btn")
        expect(more_btn).to_be_visible()
        more_btn.click()
        settings_line = page.locator('[data-testid="pc-settings-line"]')
        expect(settings_line).to_be_visible()
        model_trigger = settings_line.locator("button.pc-settings-item").first
        initial_model_label = (model_trigger.inner_text() or "").strip()
        assert initial_model_label
        model_trigger.click()

        model_pop = page.locator('.pc-pop.pc-model-pop[role="dialog"]')
        expect(model_pop).to_be_visible()
        model_search = model_pop.locator(".pc-model-search")
        expect(model_search).to_be_focused()
        options = model_pop.get_by_role("option")
        assert options.count() > 0
        assert model_pop.locator('[role="option"][aria-selected="true"]').count() > 0
        model_search.press("ArrowDown")
        assert (model_search.get_attribute("aria-activedescendant") or "").endswith("-option-1")
        model_search.fill("no-such-model-route")
        expect(model_pop.locator(".pc-model-empty")).to_contain_text("Kein Modell passt")
        model_search.fill("")
        model_search.press("Escape")
        expect(model_pop).to_have_count(0)
        expect(more_btn).to_be_focused()

        more_btn.click()
        expect(settings_line).to_be_visible()
        model_trigger = settings_line.locator("button.pc-settings-item").first
        model_trigger.click()
        expect(model_pop).to_be_visible()
        alternate_options = model_pop.locator('[role="option"][aria-selected="false"]')
        selected_option = alternate_options.first if alternate_options.count() > 0 else model_pop.get_by_role("option").first
        selected_model_name = (selected_option.locator(".pc-model-name").inner_text() or "").strip()
        assert selected_model_name
        selected_option.click()
        expect(model_pop).to_have_count(0)
        expect(more_btn).to_be_focused()
        more_btn.click()
        updated_model_label = (settings_line.locator("button.pc-settings-item").first.inner_text() or "").strip()
        assert updated_model_label
        if alternate_options.count() > 0:
            assert updated_model_label == selected_model_name
        more_btn.click()
        expect(settings_line).to_have_count(0)

        # Hard composer keyboard contract: plain Enter inserts newline WITHOUT sending; Control+Enter sends
        chat_input = chat_pane.locator("textarea.pc-input")
        user_turns_before = chat_pane.locator(".chat-turn.user.msg-side-right").count()
        chat_input.fill("First line")
        chat_input.press("Enter")
        expect(chat_input).to_have_value("First line\n")
        assert chat_pane.locator(".chat-turn.user.msg-side-right").count() == user_turns_before

        user_prompt = "Hello Main Agent, verify workspace status for Playwright."
        chat_input.fill(user_prompt)
        chat_input.press("Control+Enter")

        user_bubble = chat_pane.locator(".chat-turn.user.msg-side-right").last
        expect(user_bubble).to_be_visible()
        expect(user_bubble).to_contain_text(user_prompt)

        # Working Solar System planet avatar animates while streaming, stops under prefers-reduced-motion
        thinking_planet = chat_pane.locator(".chat-thinking-row .planet-avatar-wrap")
        expect(thinking_planet).to_be_visible()
        expect(thinking_planet).to_have_attribute("data-planet", "saturn")
        expect(thinking_planet).to_have_attribute("data-state", "working")
        expect(thinking_planet.locator(".planet-stage")).to_have_css("animation-name", "planet-float")
        expect(thinking_planet.locator(".planet-pupils")).to_have_css("animation-name", "planet-eye-glance")
        page.emulate_media(reduced_motion="reduce")
        expect(thinking_planet.locator(".planet-stage")).to_have_css("animation-name", "none")
        expect(thinking_planet.locator(".planet-pupils")).to_have_css("animation-name", "none")
        page.emulate_media(reduced_motion="no-preference")

        defer_main_reply = False
        if len(held_main_reply) == 0:
            raise AssertionError("Expected a held main-agent reply, captured none")
        for socket, reply in held_main_reply:
            socket.send(reply)

        expect(chat_pane.locator(".chat-thinking-row")).to_have_count(0)
        assistant_row = chat_pane.locator(".chat-turn.assistant.msg-side-left").last
        expect(assistant_row).to_be_visible()
        assistant_turn = assistant_row.locator(".chat-prose-assistant.role-orchestrator")
        expect(assistant_turn).to_be_visible()
        expect(assistant_turn).not_to_be_empty()
        expect(assistant_row.locator(".planet-avatar-wrap")).to_have_attribute("data-planet", "saturn")
        expect(assistant_row.locator(".planet-avatar-wrap")).to_have_attribute("data-state", "idle")
        expect(assistant_row.locator(".planet-avatar-wrap .planet-stage")).to_have_css("animation-name", "none")

        # Live collapsed tool log + turn duration (even with 0 git diff changes)
        expect(chat_pane.locator('[data-tool-log="true"]').first).to_be_visible()
        expect(chat_pane.locator('[data-turn-duration="true"]').first).to_be_visible()

        assert_planet_avatars_and_images_healthy(page, require_planet=True)
        expect(assistant_turn).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        expect(assistant_turn).to_have_css("border-left-width", "0px")
        capture_studio(page, "main-agent-vanta")
        toggle_theme(page)
        expect(assistant_turn).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        expect(assistant_turn).to_have_css("border-left-width", "0px")
        capture_studio(page, "main-agent-light")
        toggle_theme(page)

        # Reload persistence: collapsed tool log & turn duration survive full page reload
        page.reload(wait_until="domcontentloaded")
        expect(shell).to_be_visible()
        expect(chat_pane.locator(".chat-turn.assistant.msg-side-left").last).to_be_visible()
        expect(chat_pane.locator('[data-tool-log="true"]').first).to_be_visible()
        expect(chat_pane.locator('[data-turn-duration="true"]').first).to_be_visible()

        # Quick Jump palette via header search button
        page.locator(".center-header").get_by_role("button", name="Schnellsuche").click()
        palette = page.get_by_role("dialog", name="Schnellsuche")
        expect(palette).to_be_visible()
        expect(palette.get_by_role("textbox")).to_be_focused()
        capture_studio(page, "studio-quick-jump")
        page.keyboard.press("Escape")
        expect(palette).to_have_count(0)

        # Responsive checks: 1024px & 390px zero horizontal overflow + mobile drawer aria-expanded
        page.set_viewport_size({"width": 1024, "height": 768})
        expect(chat_input).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")

        page.set_viewport_size({"width": 390, "height": 760})
        expect(chat_input).to_be_visible()
        mobile_drawer_btn = page.locator(".center-header .drawer-toggle-btn")
        expect(mobile_drawer_btn).to_be_visible()
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
        capture_studio(page, "main-agent-mobile")
        page.set_viewport_size({"width": 1440, "height": 900})

        # Stick-to-bottom / "Zum Neuesten" check
        conversation = chat_pane.get_by_role("region", name="Unterhaltung mit dem Hauptagenten")
        chat_input.fill("Implementation review\n\n" + "\n".join(f"- Review point {i}: verify scroll follow." for i in range(60)))
        chat_input.press("Control+Enter")
        expect(user_bubble).to_contain_text("Review point 59")
        expect(chat_pane.locator(".chat-turn.assistant.msg-side-left .chat-prose-assistant").last).to_contain_text("Implementation review")
        page.wait_for_function(
            "() => { const el = document.querySelector('.world-pane:not(.hidden) .chat-stream'); return el && el.scrollHeight > el.clientHeight + 200 && el.scrollTop > 100; }"
        )
        conversation.evaluate("el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); }")
        jump = chat_pane.get_by_role("button", name="Zum Neuesten")
        expect(jump).to_be_visible()
        chat_input.fill("Keep my place while this response arrives.")
        chat_input.press("Control+Enter")
        expect(user_bubble).to_contain_text("Keep my place")
        expect(chat_pane.locator(".chat-turn.assistant.msg-side-left .chat-prose-assistant").last).to_contain_text("Keep my place")
        assert conversation.evaluate("el => el.scrollTop < 56")
        jump.click()
        expect(jump).to_have_count(0)
        expect(conversation).to_be_focused()
        assert conversation.evaluate("el => el.scrollHeight - el.clientHeight - el.scrollTop < 56")

        # 4. Open In-App Browser (Docs inline edit + comment chip, Image viewer, 3D GLB, Git Diff, 4-mode dock)
        page.locator(".center-header").get_by_role("button", name="Dateien und Vorschau").click()
        browser_shell = page.locator('[data-testid="browser-workspace-shell"]')
        expect(browser_shell).to_be_visible()
        expect(browser_shell).to_have_attribute("data-dock-mode", "right")
        expect(browser_shell.locator(".browser-chrome-tabs")).to_be_visible()
        expect(browser_shell.locator(".browser-chrome-nav")).to_be_visible()
        # Topology B auto-collapses .side-drawer when browser opens at <1600px
        expect(sidebar).to_have_count(0)
        assert_topology_b_glass_restraint(page, "Main Studio + Right Dock Browser")

        # Verify legacy Annotate / Pins buttons and .browser-resize-gutter do NOT exist anywhere in DOM
        expect(page.locator(".iab-annotate-toggle")).to_have_count(0)
        expect(page.locator(".iab-pins-btn")).to_have_count(0)
        expect(page.get_by_role("button", name="Annotate")).to_have_count(0)
        expect(page.locator("button", has_text="Pins (")).to_have_count(0)
        expect(page.locator(".browser-resize-gutter")).to_have_count(0)

        open_browser_quick_item(browser_shell, "roadmap.md")
        doc_block = browser_shell.locator(".iab-doc-stage .doc-block").first
        expect(doc_block).to_be_visible()

        # 4a. Inline Doc edit + PUT /api/projects/:id/artifact save + preview verification
        browser_shell.locator('[data-testid="doc-edit-btn"]').click()
        doc_editor = browser_shell.locator('[data-testid="doc-editor-textarea"]')
        expect(doc_editor).to_be_visible()
        updated_marker = "Playwright V2 Inline Edit Verified"
        current_md = doc_editor.input_value()
        doc_editor.fill(f"{current_md}\n\n## {updated_marker}\nSaved via inline DocViewer editor.\n")
        expect(browser_shell.locator('[data-testid="doc-unsaved-indicator"]')).to_be_visible()

        with page.expect_response(
            lambda r: "/artifact" in r.url and r.request.method == "PUT"
        ) as put_resp_info:
            browser_shell.locator('[data-testid="doc-save-btn"]').click()
        put_resp = put_resp_info.value
        if put_resp.status != 200:
            raise AssertionError(f"Expected PUT /artifact 200, got {put_resp.status}")

        expect(doc_editor).to_have_count(0)
        expect(browser_shell.locator(".iab-doc-stage")).to_contain_text(updated_marker)

        # 4b. Inline Doc block hover -> Comment pill -> PrecisionComposer removable attachment chip
        doc_block = browser_shell.locator(".iab-doc-stage .doc-block").first
        doc_block.hover()
        comment_pill_btn = doc_block.get_by_role("button", name="Comment on block")
        expect(comment_pill_btn).to_be_visible()
        comment_pill_btn.click()

        doc_comment_dialog = browser_shell.get_by_role("dialog", name="Comment to chat")
        expect(doc_comment_dialog).to_be_visible()
        doc_comment_text = "Verify roadmap V2 inline comment chip."
        doc_comment_dialog.locator("textarea").fill(doc_comment_text)
        doc_comment_dialog.get_by_role("button", name="Add to Main Agent").click()
        expect(doc_comment_dialog).to_have_count(0)

        doc_chip = chat_pane.locator('[data-testid="pc-attachments"] .pc-att-chip').first
        expect(doc_chip).to_be_visible()
        expect(doc_chip).to_contain_text("roadmap.md")
        expect(doc_chip).to_contain_text(doc_comment_text)
        doc_chip_remove = doc_chip.locator(".pc-att-remove")
        expect(doc_chip_remove).to_be_visible()
        doc_chip_remove.click()
        expect(chat_pane.locator('[data-testid="pc-attachments"]')).to_have_count(0)

        # 4c. Image viewer (ui-mockup.svg) -> floating micro-toolbar + Add to Chat thumbnail chip
        open_browser_quick_item(browser_shell, "ui-mockup.svg")
        expect(browser_shell.locator(".iab-image-stage")).to_be_visible()
        expect(browser_shell.locator(".image-zoom-toolbar")).to_be_visible()
        img_el = browser_shell.locator(".iab-image-stage img")
        expect(img_el).to_be_visible()
        expect(img_el).to_have_js_property("complete", True)
        natural_w = img_el.evaluate("el => el.naturalWidth")
        if not isinstance(natural_w, (int, float)) or natural_w <= 0:
            raise AssertionError(f"Expected ui-mockup.svg naturalWidth > 0, got {natural_w}")
        img_box = img_el.bounding_box()
        if not img_box or img_box["width"] <= 0 or img_box["height"] <= 0:
            raise AssertionError(f"Expected ui-mockup.svg non-zero bounding box, got {img_box}")

        img_toolbar = browser_shell.locator(".iab-image-toolbar")
        expect(img_toolbar).to_be_visible()
        expect(img_toolbar).to_contain_text("Comment")
        img_toolbar.get_by_role("button", name="Add to Main Agent").click()

        img_chip = chat_pane.locator('[data-testid="pc-attachments"] .pc-att-chip').first
        expect(img_chip).to_be_visible()
        expect(img_chip).to_contain_text("ui-mockup.svg")
        img_thumb = img_chip.locator("img.pc-att-thumb")
        expect(img_thumb).to_be_visible()
        expect(img_thumb).to_have_js_property("complete", True)
        thumb_nw = img_thumb.evaluate("el => el.naturalWidth")
        if not isinstance(thumb_nw, (int, float)) or thumb_nw <= 0:
            raise AssertionError(f"Expected composer thumbnail naturalWidth > 0, got {thumb_nw}")
        assert_planet_avatars_and_images_healthy(page, require_planet=True)
        expect(chat_input).to_have_value("")
        attachment_send = chat_pane.get_by_role("button", name="Nachricht senden")
        expect(attachment_send).to_be_enabled()
        attachment_send.click()
        expect(chat_pane.locator('[data-testid="pc-attachments"]')).to_have_count(0)
        expect(chat_pane.locator(".chat-turn.user").last).to_contain_text("ui-mockup.svg")

        # 4d. 3D Model viewer (hero-monolith.glb) — lazy Three.js chunk + canvas mount
        open_browser_quick_item(browser_shell, "hero-monolith.glb")
        model_stage = browser_shell.locator(".model3d-stage")
        expect(model_stage).to_be_visible()
        canvas_el = model_stage.locator("canvas")
        expect(canvas_el).to_be_visible()
        box = canvas_el.bounding_box()
        if not box or box["width"] <= 0 or box["height"] <= 0:
            raise AssertionError(f"Expected 3D canvas non-zero bounding box, got {box}")
        expect(browser_shell.locator(".model3d-preset-toolbar")).to_be_visible()
        expect(browser_shell.locator(".iab-3d-hud")).to_contain_text("GLB loaded")
        capture_studio(page, "studio-browser")

        # 4e. Diff viewer
        open_browser_quick_item(browser_shell, "diff://HEAD")
        expect(browser_shell.locator(".iab-diff-stage")).to_be_visible()
        expect(browser_shell.locator(".iab-diff-meta")).to_be_visible()

        # 4f. Browser 4-mode Dock switching (right -> bottom -> float -> fullscreen -> right)
        browser_shell.locator('[data-dock-btn="bottom"]').click()
        expect(browser_shell).to_have_attribute("data-dock-mode", "bottom")
        bottom_box = browser_shell.bounding_box()
        if not bottom_box or bottom_box["width"] <= 0 or bottom_box["height"] <= 0:
            raise AssertionError(f"Expected non-zero bottom dock bounding box, got {bottom_box}")

        browser_shell.locator('[data-dock-btn="float"]').click()
        expect(browser_shell).to_have_attribute("data-dock-mode", "float")
        expect(browser_shell.locator('[data-resize-handle="se"]')).to_be_visible()
        float_box = browser_shell.bounding_box()
        if not float_box or float_box["width"] <= 0 or float_box["height"] <= 0:
            raise AssertionError(f"Expected non-zero float dock bounding box, got {float_box}")

        browser_shell.locator('[data-dock-btn="fullscreen"]').click()
        expect(browser_shell).to_have_attribute("data-dock-mode", "fullscreen")
        expect(page.locator(".center-column")).to_be_hidden()

        browser_shell.locator('[data-dock-btn="right"]').click()
        expect(browser_shell).to_have_attribute("data-dock-mode", "right")
        expect(page.locator(".center-column")).to_be_visible()

        # Close browser sidebar cleanly
        browser_shell.locator(".iab-close").click()
        expect(browser_shell).to_have_count(0)

        # 4g. Contextual panel close/reopen, disabled split regression, and single-instance BotProfileDrawer
        header_drawer_toggle = page.locator(".center-header .drawer-toggle-btn")
        if sidebar.count() == 0:
            expect(header_drawer_toggle).to_be_visible()
            header_drawer_toggle.click()
            expect(sidebar).to_be_visible()
        page.keyboard.press("Control+b")
        expect(sidebar).to_have_count(0)
        expect(header_drawer_toggle).to_be_visible()
        header_drawer_toggle.click()
        expect(sidebar).to_be_visible()

        expect(page.locator('[data-testid="split-chat-toggle-btn"]')).to_have_count(0)
        page.keyboard.press("Control+Shift+S")
        expect(page.locator(".world-container.split-active")).to_have_count(0)

        profile_btn = page.locator('[data-testid="rail-profile-btn"]')
        expect(page.locator(".bf-profile-drawer")).to_have_count(0)
        profile_btn.click()
        profile_drawer = page.get_by_role("dialog", name="Bot-Profil")
        expect(profile_drawer).to_be_visible()
        expect(page.locator(".bf-profile-drawer")).to_have_count(1)
        expect(profile_drawer).to_contain_text("Meta-Orchestrator")
        expect(profile_drawer).to_contain_text("Orchestrator")
        expect(profile_drawer).to_contain_text("Order I · Sovereign")
        monogram_btn = profile_drawer.locator(".bf-profile-toggle-btn")
        expect(monogram_btn).to_have_text("SIEGEL AN")
        monogram_btn.click()
        expect(monogram_btn).to_have_text("MONOGRAMM AN")
        monogram_btn.click()
        expect(monogram_btn).to_have_text("SIEGEL AN")
        assert_planet_avatars_and_images_healthy(page, require_planet=True)
        capture_studio(page, "workspace-profile-main")
        page.keyboard.press("Escape")
        expect(page.locator(".bf-profile-drawer")).to_have_count(0)

        # 5. Switch via icon rail to Engineering Teams -> verify Ref 3 cards -> Team-Chat -> Spawn Atlas -> German TodoBoardView
        page.locator('[data-testid="rail-teams-btn"]').click()
        teams_view = page.locator('[data-testid="teams-view"]')
        expect(teams_view).to_be_visible()
        expect(teams_view.locator(".teams-title")).to_have_text("Engineering Teams")
        assert_planet_avatars_and_images_healthy(page, require_planet=True)

        teams_view.get_by_role("button", name="Team-Chat").click()
        bots_shell = page.locator(".bots-center-shell")
        bots_header_controls = page.locator('.bots-topbar [aria-label="Bot controls"]')
        expect(bots_shell).to_be_visible()
        expect(bots_header_controls).to_be_visible()
        expect(page.locator(".bot-control-tab")).to_have_count(0)
        expect(bots_shell.locator(".bcs-root")).to_be_visible()
        feed_items = bots_shell.locator(".group-msg-row, .bcs-artifact, .bcs-system, .bcs-verify, .bcs-trace")
        if feed_items.count() == 0:
            expect(bots_shell.locator(".bcs-empty-title")).to_contain_text("Team-Chat")
            expect(bots_shell.locator(".bcs-empty .planet-avatar-wrap, .bcs-empty .planet-cluster").first).to_be_visible()
            expect(bots_shell.locator(".bcs-empty .bf-orb-shell")).to_have_count(0)
        else:
            expect(feed_items.first).to_be_visible()

        expect(sidebar.locator("button", has_text="Debates & Verifier")).to_have_count(0)
        if "Debates & Verifier" in sidebar.inner_text():
            raise AssertionError("Legacy 'Debates & Verifier' entry must not exist in sidebar")

        # Click + Bot to open BotSpawnModal and spawn peer bot "Atlas"
        bots_header_controls.locator('button[title="Neuen Bot im Projekt starten"]').click()
        spawn_dialog = page.get_by_role("dialog", name="Projekt-Bot starten")
        expect(spawn_dialog).to_be_visible()
        spawn_dialog.get_by_placeholder("e.g. Forge-2").fill("Atlas")
        spawn_dialog.get_by_role("button", name="Spawn Bot").click()
        expect(spawn_dialog).to_have_count(0)

        expect(page.locator(".center-header-title")).to_contain_text("Atlas")
        assert_planet_avatars_and_images_healthy(page, require_planet=True)

        # Open BotProfileDrawer from Atlas header planet avatar and close via Close button
        page.get_by_role("button", name="Atlas Profil").click()
        expect(page.locator(".bf-profile-drawer")).to_have_count(1)
        expect(page.get_by_role("dialog", name="Bot-Profil")).to_contain_text("Atlas")
        page.locator(".bf-profile-footer").get_by_role("button", name="Close").click()
        expect(page.locator(".bf-profile-drawer")).to_have_count(0)

        if capture_dir := os.environ.get("BF_UI_CAPTURE_DIR"):
            page.screenshot(path=os.path.join(capture_dir, "bots-desktop-vanta.png"), animations="disabled")
            toggle_theme(page)
            expect(html_el).to_have_attribute("data-theme", "light")
            page.screenshot(path=os.path.join(capture_dir, "bots-desktop-light.png"), animations="disabled")
            toggle_theme(page)

        # Aufgaben (TodoBoardView): quick-add, row expand, German Alle / Nach Bot / Nach Status tabs
        page.locator('[data-testid="rail-boards-btn"]').click()
        expect(page.locator(".center-header-title")).to_contain_text("Aufgaben")
        expect(bots_shell.locator(".todo-board-root")).to_be_visible()
        expect(bots_shell.locator(".todo-board-header")).to_be_visible()
        expect(bots_shell.locator(".todo-board-progress-track")).to_be_visible()
        capture_studio(page, "studio-task-board")
        expect(bots_shell.locator(".kanban-grid")).to_have_count(0)

        quick_add_input = bots_shell.locator('[data-testid="todo-quick-add-input"]')
        expect(quick_add_input).to_be_visible()
        todo_title = "Playwright V2 Animated Todo"
        quick_add_input.fill(todo_title)
        bots_shell.locator('form.todo-board-quickadd button[type="submit"]').click()

        created_row = bots_shell.locator(".todo-board-row", has_text=todo_title)
        expect(created_row).to_be_visible()
        created_row.locator(".todo-board-title-btn").click()
        expect(created_row.locator(".todo-board-drawer-wrap.is-open")).to_be_visible()

        grouping_tabs = bots_shell.locator('[role="tablist"][aria-label="Aufgaben-Gruppierung"]')
        grouping_tabs.get_by_role("tab", name="Nach Bot").click()
        expect(grouping_tabs.get_by_role("tab", name="Nach Bot")).to_have_attribute("aria-selected", "true")
        expect(bots_shell.locator(".todo-board-section-head", has_text="Nicht zugewiesen")).to_be_visible()
        expect(bots_shell.locator(".todo-board-group-bot-btn", has_text="Atlas")).to_be_visible()

        grouping_tabs.get_by_role("tab", name="Nach Status").click()
        expect(grouping_tabs.get_by_role("tab", name="Nach Status")).to_have_attribute("aria-selected", "true")
        expect(bots_shell.locator(".todo-board-section", has_text="Bereit / Backlog")).to_be_visible()

        grouping_tabs.get_by_role("tab", name="Alle").click()
        expect(grouping_tabs.get_by_role("tab", name="Alle")).to_have_attribute("aria-selected", "true")
        expect(bots_shell.locator(".todo-board-row", has_text=todo_title)).to_be_visible()

        # Secondary views reachable via Werkzeuge & Ansichten menu: Checkpoints & Merge + Self-Mod Sandbox
        open_rail_tool(page, "Checkpoints & Merge")
        expect(page.locator(".center-header-title")).to_contain_text("Checkpoints & Merge")
        expect(bots_shell.locator(".checkpoints-panel")).to_be_visible()
        expect(bots_shell).to_contain_text("Verified Merge Queue")

        open_rail_tool(page, "Self-Mod Sandbox")
        expect(page.locator(".center-header-title")).to_contain_text("Self-Mod Sandbox")
        expect(bots_shell).to_contain_text("Self-Mod Staging (Sandbox)")
        expect(bots_shell).to_contain_text("Self-Mod Pipeline")

        # 6. Open Eskalationen via Werkzeuge menu
        open_rail_tool(page, "Eskalationen")
        inbox_dialog = page.get_by_role("dialog", name="Eskalationen")
        expect(inbox_dialog).to_be_visible()
        capture_studio(page, "studio-inbox")
        inbox_dialog.get_by_role("button", name="Eskalationen schließen").click()
        expect(inbox_dialog).to_have_count(0)

        # 7. Open Speicher-Studio via Werkzeuge menu -> edit + save USER.md -> verify persisted
        open_rail_tool(page, "Speicher-Studio")
        memory_dialog = page.get_by_role("dialog", name="Speicher-Studio — L1-Prompts & L2-Fakten")
        expect(memory_dialog).to_be_visible()
        expect(memory_dialog.locator("button.subview-tab.active")).to_contain_text("USER.md")

        l1_text = "Playwright E2E preference: verify all studio panels with zero console errors."
        l1_textarea = memory_dialog.locator(".memory-studio-l1-col textarea")
        l1_textarea.fill(l1_text)
        memory_dialog.get_by_role("button", name="Save L1").click()
        expect(memory_dialog.locator(".pill.success")).to_contain_text("USER.md saved")

        memory_dialog.get_by_role("button", name="Speicher-Studio schließen").click()
        expect(memory_dialog).to_have_count(0)
        open_rail_tool(page, "Speicher-Studio")
        memory_dialog = page.get_by_role("dialog", name="Speicher-Studio — L1-Prompts & L2-Fakten")
        expect(memory_dialog.locator(".memory-studio-l1-col textarea")).to_have_value(l1_text)
        memory_dialog.get_by_role("button", name="Speicher-Studio schließen").click()
        expect(memory_dialog).to_have_count(0)

        # 8. Open Einstellungen (SettingsView) -> save OPENAI_API_KEY -> Konfiguriert -> secret never in DOM
        page.locator('[data-testid="rail-settings-btn"]').click()
        settings_dialog = page.get_by_role("dialog", name="Einstellungen & Anbieter")
        expect(settings_dialog).to_be_visible()
        capture_studio(page, "studio-settings")

        settings_dialog.locator(".settings-tabs-bar button.subview-tab", has_text="API-Schlüssel").click()
        openai_card = settings_dialog.locator(".task-card").filter(
            has=page.locator("span", has_text="OPENAI_API_KEY")
        ).first
        expect(openai_card).to_be_visible()
        expect(openai_card.locator(".pill")).to_contain_text("Fehlt")

        test_secret = "sk-pw-e2e-writeonly-secret-424242"
        openai_card.locator('input[type="password"]').fill(test_secret)
        openai_card.get_by_role("button", name="Schlüssel speichern").click()

        expect(
            settings_dialog.locator("div.pill.success").filter(has_text="OPENAI_API_KEY gespeichert.")
        ).to_contain_text("OPENAI_API_KEY gespeichert.")
        expect(openai_card.locator(".pill")).to_contain_text("Konfiguriert")

        # 8b. Wave 7B: Provider-Instanzen (BYOS) tab in German + create original-harness instance
        settings_dialog.locator('[data-testid="settings-tab-instances"]').click()
        expect(settings_dialog.locator('[data-testid="byos-safety-hint"]')).to_be_visible()
        expect(settings_dialog.locator('[data-testid="byos-safety-hint"]')).to_contain_text("Offizielle Original-Harnesses")
        settings_dialog.locator('[data-testid="add-provider-instance-btn"]').click()
        byos_form = settings_dialog.locator(".byos-form")
        expect(byos_form).to_be_visible()
        byos_form.get_by_placeholder("z. B. Claude Persönlich").fill("Claude Lokal E2E")
        byos_form.get_by_role("button", name="Speichern").click()
        byos_card = settings_dialog.locator(".byos-card", has_text="Claude Lokal E2E")
        expect(byos_card).to_be_visible()
        expect(byos_card).to_contain_text("Claude Code CLI")
        expect(byos_card.locator('[data-testid="provider-auth-pill"]')).to_be_visible()

        # 8c. Wave 7B: MCP-Plugins tab in German + create T3-standard MCP server with secretRef only
        settings_dialog.locator('[data-testid="settings-tab-mcp"]').click()
        expect(settings_dialog.locator('[data-testid="mcp-safety-hint"]')).to_be_visible()
        expect(settings_dialog.locator('[data-testid="mcp-safety-hint"]')).to_contain_text("T3-Standard")
        settings_dialog.locator('[data-testid="add-mcp-server-btn"]').click()
        mcp_form = settings_dialog.locator(".byos-form")
        expect(mcp_form).to_be_visible()
        mcp_form.get_by_placeholder("z. B. github-mcp").fill("github-mcp-e2e")
        mcp_form.get_by_placeholder("z. B. npx").fill("npx")
        mcp_form.get_by_placeholder("-y @modelcontextprotocol/server-github").fill("-y @modelcontextprotocol/server-github")
        mcp_form.locator("textarea").fill("GITHUB_TOKEN=OPENAI_API_KEY")
        mcp_form.get_by_role("button", name="Speichern").click()
        mcp_card = settings_dialog.locator(".byos-card", has_text="github-mcp-e2e")
        expect(mcp_card).to_be_visible()
        expect(mcp_card).to_contain_text("stdio")
        expect(mcp_card).to_contain_text("Secret-Ref: GITHUB_TOKEN → OPENAI_API_KEY")
        expect(mcp_card.locator('[data-testid="mcp-status-pill"]')).to_be_visible()

        # Verify plaintext secret string is NEVER rendered in DOM (text, HTML, or input values)
        leaked = page.evaluate(
            """(secret) => {
                if (document.documentElement.innerHTML.includes(secret)) return 'innerHTML';
                if ((document.body.innerText || '').includes(secret)) return 'innerText';
                for (const el of document.querySelectorAll('input, textarea')) {
                    if ((el.value || '').includes(secret)) return 'input_value';
                }
                return null;
            }""",
            test_secret,
        )
        if leaked is not None:
            raise AssertionError(f"Plaintext secret leaked in DOM via {leaked}!")

        settings_dialog.get_by_role("button", name="Einstellungen schließen").click()
        expect(settings_dialog).to_have_count(0)

        check_team_inbox(page, sidebar, os.environ.get("BF_UI_CAPTURE_DIR"), steer_outbox, held_acks)
        snap_after_inbox = context.request.get(f"{base_url}/api/snapshot").json()
        projects = snap_after_inbox["projects"]
        research_id = next(project["id"] for project in projects if project["name"] == "Studio Research")
        smoke_id = next(project["id"] for project in projects if project["name"] == "Playwright Smoke Project")
        assert len(steer_outbox) == 4 and all(steer["projectId"] == research_id for steer in steer_outbox)
        second_msg = (
            steer_outbox[1].get("text", "")
            if steer_outbox[1].get("type") == "team_chat.send"
            else steer_outbox[1].get("message", "")
        )
        assert "ui-mockup.svg" in second_msg

        # 9. Wave 7B: Multi-Team Engagement Switcher, Team-scoped Group Chat (@Bot routing) & Typed Escalation Card
        page.emulate_media(reduced_motion="no-preference")
        page.set_viewport_size({"width": 1440, "height": 900})

        # 9a. Assign a second engagement ("QA Audit Team") on Playwright Smoke Project
        assign_resp = context.request.post(
            f"{base_url}/api/command",
            headers={"x-bf-token": token, "content-type": "application/json"},
            data=json.dumps(
                {
                    "commandId": "cmd-pw-e2e-eng-qa",
                    "type": "engagement.assign",
                    "projectId": smoke_id,
                    "name": "QA Audit Team",
                    "role": "reviewer",
                }
            ),
        )
        if assign_resp.status != 200:
            raise AssertionError(f"engagement.assign failed: {assign_resp.status} {assign_resp.text()}")

        # Switch back to Playwright Smoke Project via TeamSwitcher
        team_btn = page.get_by_role("button", name="Team wechseln:")
        team_btn.click()
        team_search = page.get_by_role("combobox", name="Team suchen")
        team_search.fill("playwright")
        team_search.press("Enter")
        expect(team_btn).to_contain_text("Playwright Smoke Project")

        # Verify Multi-Team EngagementSwitcher in TeamsView
        page.locator('[data-testid="rail-teams-btn"]').click()
        teams_view = page.locator('[data-testid="teams-view"]')
        expect(teams_view).to_be_visible()
        eng_strip = teams_view.locator('[data-testid="teams-eng-strip"]')
        expect(eng_strip).to_be_visible()
        expect(eng_strip.locator(".teams-eng-pill")).to_have_count(2)
        qa_pill = eng_strip.locator(".teams-eng-pill", has_text="QA Audit Team")
        expect(qa_pill).to_be_visible()
        qa_pill.click()
        expect(qa_pill).to_have_attribute("aria-pressed", "true")
        assert_planet_avatars_and_images_healthy(page, require_planet=True)

        # Open Team-scoped Group Chat and verify EngagementSwitcher + @Bot mention chips & routing hint
        teams_view.get_by_role("button", name="Team-Chat").click()
        bots_shell = page.locator(".bots-center-shell")
        chat_eng_strip = bots_shell.locator('[data-testid="teams-eng-strip"]')
        expect(chat_eng_strip).to_be_visible()
        mention_bar = bots_shell.locator('[data-testid="team-mention-bar"]')
        expect(mention_bar).to_be_visible()
        expect(mention_bar.locator(".bots-routing-hint")).to_contain_text("Normale Nachricht →")
        expect(mention_bar.locator(".bots-routing-hint")).to_contain_text("@BotName → direkter Bot")
        first_chip = mention_bar.locator(".mention-chip").first
        expect(first_chip).to_be_visible()
        first_chip.click()
        expect(mention_bar.locator(".mention-chip.is-active")).to_be_visible()

        group_composer = bots_shell.locator("textarea.pc-input")
        isolated_msg = "Wave7B QA Audit isolated ping"
        group_composer.fill(isolated_msg)
        group_composer.press("Control+Enter")
        expect(bots_shell.locator(".bcs-bubble.human").last).to_contain_text(isolated_msg)

        # Switch to the primary engagement pill and confirm QA Audit Team's message is isolated
        primary_pill = chat_eng_strip.locator(".teams-eng-pill").first
        primary_pill.click()
        expect(primary_pill).to_have_attribute("aria-pressed", "true")
        expect(bots_shell.locator(".bcs-bubble.human", has_text=isolated_msg)).to_have_count(0)

        # 9b. Wave 7B: Typed Escalation card rendering (Berechtigung, Empfohlen, Später snooze, Freigeben)
        meta_agent = next(a for a in snap_after_inbox["agents"] if a.get("scope") == "global")
        esc_resp = context.request.post(
            f"{base_url}/api/mcp/bf_selfmod_propose",
            headers={"x-bf-token": token, "content-type": "application/json"},
            data=json.dumps(
                {
                    "projectId": smoke_id,
                    "agentId": meta_agent["id"],
                    "args": {
                        "kind": "config",
                        "targetId": "hub-config",
                        "title": "E2E Concurrency Tune",
                        "rationale": "Verify typed Devin-style escalation card in Playwright",
                        "content": '{"guardrails":{"maxConcurrentAgents":5}}',
                    },
                }
            ),
        )
        if esc_resp.status != 200:
            raise AssertionError(f"bf_selfmod_propose failed: {esc_resp.status} {esc_resp.text()}")
        esc_body = esc_resp.json()
        if not esc_body.get("staged") or not (esc_body.get("escalation") or {}).get("id"):
            raise AssertionError(f"bf_selfmod_propose did not create escalation: {esc_body}")

        open_rail_tool(page, "Braucht dich")
        nyr = page.locator('[data-testid="needs-you-rangefinder"]')
        expect(nyr).to_be_visible()
        expect(nyr).to_contain_text("E2E Concurrency Tune")
        expect(nyr.locator(".nyr-meta-tag", has_text="Berechtigung")).to_be_visible()
        expect(nyr.locator('[data-testid="nyr-recommended"]')).to_contain_text("Empfohlen")

        # Snooze ("Später") -> shows Zurückgestellt bis HH:MM
        snooze_btn = nyr.locator('[data-testid="nyr-snooze-btn"]')
        expect(snooze_btn).to_contain_text("Später")
        snooze_btn.click()
        expect(nyr.locator('[data-testid="nyr-snoozed"]')).to_be_visible()
        expect(nyr.locator('[data-testid="nyr-snoozed"]')).to_contain_text("Zurückgestellt bis")

        # Decide with custom reply ("Freigeben") -> resolves escalation cleanly
        nyr.get_by_label("Optionale Antwort an den Bot").fill("Freigegeben im E2E-Check")
        nyr.get_by_role("button", name="Freigeben", exact=True).click()
        expect(nyr).to_contain_text("Keine offenen Entscheidungen")
        nyr.get_by_role("button", name="Entscheidungsfenster schließen").click()
        expect(nyr).to_have_count(0)

        context.close()
        browser.close()

    if page_errors or console_errors:
        joined = "\n".join(page_errors + console_errors)
        raise AssertionError(f"Uncaught browser errors detected:\n{joined}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
