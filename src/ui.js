/*
 * WiFi MIDI for Schwung.
 *
 * One RTP-MIDI (AppleMIDI) session belongs to the Move rather than to a module:
 * a daemon in the shared tree owns the published port, the session and the
 * Bonjour listing, and every module feeds it through a Unix socket. That is
 * why a host like AUM keeps "Ableton-Move" selected when this module closes.
 *
 * The module sandbox has no socket API, so this page only drives the shared
 * library: the first load publishes the daemon, the boot hook, the Config rows
 * and the Signal Chain effect, and every load after that keeps a client
 * attached while it is open.
 */

import { MoveBack, MoveMainKnob, MoveMainButton, MoveShift } from '/data/UserData/schwung/shared/constants.mjs';
import { drawMenuHeader, drawMenuList, drawMenuFooter,
         menuLayoutDefaults } from '/data/UserData/schwung/shared/menu_layout.mjs';
import { createMenuState, handleMenuInput } from '/data/UserData/schwung/shared/menu_nav.mjs';
import { createMenuStack } from '/data/UserData/schwung/shared/menu_stack.mjs';
import { formatItemValue } from '/data/UserData/schwung/shared/menu_items.mjs';
import { openTextEntry, isTextEntryActive, handleTextEntryMidi,
         drawTextEntry, tickTextEntry } from '/data/UserData/schwung/shared/text_entry.mjs';
import * as wifiMidi from '/data/UserData/schwung/modules/tools/wifi-midi/wifi_midi.mjs';

/* Where the daemon, the launcher and the chain effect are published from. */
const MODULE_DIR = '/data/UserData/schwung/modules/tools/wifi-midi';

const REDRAW_INTERVAL = 6;

let menuState = null;
let menuStack = null;
let shiftHeld = false;
let tickCount = 0;
let needsRedraw = true;

/* The rows and the config are shared, so every module's page looks the same
 * and edits the one peer address. */
function pageItems() {
    return wifiMidi.items({
        editHost: () => { needsRedraw = true; },
        onChange: () => { needsRedraw = true; }
    });
}

function ensureMenu() {
    if (menuStack && menuStack.depth() > 0) return;
    menuState = createMenuState();
    menuStack = createMenuStack();
    menuStack.push({ title: 'WiFi MIDI', items: pageItems(), selectedIndex: 0 });
}

function draw() {
    ensureMenu();
    /* Every view clears first: the shadow UI has no backbuffer for modules, so
     * a redraw without this paints the new list over the old one and the screen
     * turns into overlapping rows as soon as the jog moves. */
    clear_screen();
    const top = menuStack.current();
    const footer = menuState.editing ? 'Jog:Change Clk:Save' : 'Jog:Scroll Clk:Edit';

    drawMenuHeader('WiFi MIDI');
    drawMenuList({
        items: top.items,
        selectedIndex: menuState.selectedIndex,
        listArea: { topY: menuLayoutDefaults.listTopY, bottomY: menuLayoutDefaults.listBottomWithFooter },
        valueAlignRight: true,
        valueX: 40,
        labelGap: 4,
        getLabel: (item) => (item ? (item.label || '') : ''),
        getValue: (item, index) => {
            if (!item) return '';
            const isEditing = menuState.editing && index === menuState.selectedIndex;
            return formatItemValue(item, isEditing, menuState.editValue);
        }
    });
    drawMenuFooter(footer);
}

function openHostEntry() {
    openTextEntry({
        title: 'WiFi Host IP',
        initialText: wifiMidi.config().host,
        onConfirm: (text) => {
            wifiMidi.config().host = text.trim();
            wifiMidi.save();
            /* A new peer is a new session: restart the shared daemon. */
            wifiMidi.restart();
            needsRedraw = true;
        }
    });
    menuState.editing = false;
    menuState.editValue = null;
    needsRedraw = true;
}

function handleCC(cc, val) {
    if (cc === MoveShift) {
        shiftHeld = val > 63;
        needsRedraw = true;
        return;
    }

    if (cc === MoveBack && val > 63) {
        /* Leave the session to the daemon: the peer keeps it while the next
         * module takes over the notes. */
        wifiMidi.detach();
        host_exit_module();
        return;
    }

    ensureMenu();

    if (cc === MoveMainButton && val > 63) {
        const item = menuStack.current().items[menuState.selectedIndex];
        if (item && item.label === 'Host') {
            openHostEntry();
            return;
        }
        /* Read-only rows, including the ones Schwung owns. */
        if (item && (item.readOnly || item.label === 'Status' || item.label === 'Move IP')) return;
    }

    handleMenuInput({
        cc,
        value: val,
        items: menuStack.current().items,
        state: menuState,
        stack: menuStack,
        shiftHeld
    });

    /* Bring the session up as soon as WiFi is on, so Status reads Live before
     * the first note instead of after it. */
    wifiMidi.ensure();
    wifiMidi.tick();

    needsRedraw = true;
}

function onMidiMessage(msg) {
    if (!msg || msg.length < 3) return;
    /* Text entry handles its own MIDI while the host field is open. */
    if (isTextEntryActive()) {
        handleTextEntryMidi(msg);
        return;
    }
    if ((msg[0] & 0xF0) === 0xB0) handleCC(msg[1], msg[2]);
}

function drawTick() {
    if (isTextEntryActive()) {
        tickTextEntry();
        drawTextEntry();
        return true;
    }
    if (tickCount % REDRAW_INTERVAL === 0) needsRedraw = true;
    if (!needsRedraw) return false;
    draw();
    needsRedraw = false;
    return true;
}

function init() {
    /* The first load is what publishes the daemon, the boot hook, the Config
     * rows and the chain effect; later loads only re-check them. */
    wifiMidi.install(MODULE_DIR);
    wifiMidi.tick();
    ensureMenu();
    needsRedraw = true;
    draw();
}

function tick() {
    tickCount++;
    /* Keep the shared daemon, its listing and our client alive. */
    wifiMidi.tick();
    drawTick();
}

/* Export module interface */
globalThis.init = init;
globalThis.tick = tick;
globalThis.onMidiMessageInternal = onMidiMessage;
globalThis.onMidiMessageExternal = function () {};
