/**
 * pinned-folders: a PINNED tab in the Desktop sidebar that files your pinned
 * chats into folders, nested to any depth.
 *
 * - Pins come from the backend's own pinned flag (all profiles). A new pin
 *   lands in "Unsorted"; the folder layout never changes a pin.
 * - Folders: drag to reorder or nest, rename, color, delete (contents move up
 *   a level). Chats: drag between folders, or ⋯ / right-click → Move to.
 * - Collapsed folders show unread and agent-working activity from inside.
 * - Filter box, "Open all as tabs", layout export/import via the clipboard.
 * - Layout is stored on the connected backend ($HERMES_HOME/pinned-folders/
 *   layout.json, served by dashboard/plugin_api.py) and cached per connection
 *   in ctx.storage, so every app on that backend sees the same folders and an
 *   agent on the server can file chats. Collapse state and view stay local.
 *   Without the backend half the plugin falls back to local-only storage.
 *
 * Two builds come from this one file. Blocks between `// #full` and `// #end`
 * reach past the plugin SDK (the full build's direct unpin, auto-pin chats
 * you start, hide core's flat Pinned list); scripts/build.mjs deletes them
 * to make desktop/plugin.js. Catalog unpin uses host.sessions.pin only.
 *
 * Plain ESM, loaded uncompiled: jsx()/jsxs() calls only.
 */

import {
  // #full
  ackStoredSessionId,
  // #end
  Button,
  Codicon,
  ColorSwatches,
  ConfirmDialog,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DisclosureCaret,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  host,
  Input,
  PROFILE_SWATCHES,
  SearchField,
  SessionStatusDot,
  SidebarRowLead,
  // #full
  translateNow,
  // #end
  useValue
} from '@hermes/plugin-sdk'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ROOT = null // "À classer": a chat with no folder
const RECENT_DAYS = 30
const recencyMs = r => {
  const v = r?.last_activity_at ?? r?.last_active ?? r?.updated_at ?? r?.started_at ?? 0
  const n = typeof v === 'number' ? v : Date.parse(v) / 1000 || 0
  return n > 1e12 ? n : n * 1000
}
const POLL_MS = 4000
// #full
const POLL_HIDDEN_MS = 15000
// #end

let store = null // ctx.storage, set in register()
let os = null // ctx.os (clipboard), set in register()
let rest = null // ctx.rest (this plugin's backend namespace), set in register()

// ── pure tree ops (exported for tests) ───────────────────────────────────────

// View options from the filter menu: how chats are ordered and which are
// shown. They never touch folders, colors, placement or collapse state.
export const DEFAULT_VIEW = Object.freeze({ order: 'manual', unreadOnly: false, pinnedOnly: false, status: 'all', profile: 'all' })
const VIEW_CHOICES = { order: ['manual', 'recent'], status: ['all', 'unread', 'working'], profile: ['all', 'current'] }

// Only the user's own conversations are listed: chats opened in the desktop app,
// chats opened for him by `ouvrir-discussion` (oneshot) and imported Claude Code
// chats. Everything else (OpenBot agents over ACP, CLI/local runs, crons, Kanban,
// tool and subagent runs, Paperclip profiles) is machine work and never listed.
export const USER_SOURCES = new Set(['desktop', 'oneshot', 'claude-code'])
export const WORKER_SOURCES = new Set(['tool', 'kanban', 'subagent', 'acp', 'local', 'cron', 'cli'])
export function isWorkerRow(s) {
  if (!s) return false
  const src = String(s.source || '').toLowerCase()
  if (src && !USER_SOURCES.has(src)) return true
  return /^paperclip/.test(String(s.profile || ''))
}

export function normalizeView(v) {
  const src = v && typeof v === 'object' ? v : {}
  const pick = k => (VIEW_CHOICES[k].includes(src[k]) ? src[k] : DEFAULT_VIEW[k])
  return { order: pick('order'), unreadOnly: src.unreadOnly === true, pinnedOnly: src.pinnedOnly === true, status: pick('status'), profile: pick('profile') }
}

const empty = () => ({ folders: [], placed: {}, order: [], pinned: [], closed: [], status: {}, wait: {}, titles: {}, collapsed: {}, foldersOrdered: true, view: { ...DEFAULT_VIEW } })

// ── Grille (v0.8.0): status and wait mark per chat ──
// status: { sessionId: 'cours' | 'veille' } (absent = En cours). Clos is the
// `closed` list (chat archived), so a stored 'clos' moves there on load.
// wait: { sessionId: { who, due? } }, due = 'YYYY-MM-DD'. titles: titles of
// closed chats (archived chats are no longer listed).
export const STATUSES = ['cours', 'veille', 'clos']
const DUE_RE = /^\d{4}-\d{2}-\d{2}$/
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v)

export function normalizeWait(w) {
  if (!isObj(w) || typeof w.who !== 'string' || !w.who.trim()) return null
  const out = { who: w.who.trim().slice(0, 80) }
  if (typeof w.due === 'string' && DUE_RE.test(w.due)) out.due = w.due
  return out
}

function normalizeMarks(v, closedIn) {
  const closed = [...closedIn]
  const status = {}
  for (const [k, s] of Object.entries(isObj(v.status) ? v.status : {})) {
    if (!k) continue
    if (s === 'cours' || s === 'veille') status[k] = s
    else if (s === 'clos' && !closed.includes(k)) closed.push(k)
  }
  const wait = {}
  for (const [k, w] of Object.entries(isObj(v.wait) ? v.wait : {})) {
    const n = normalizeWait(w)
    if (k && n) wait[k] = n
  }
  const titles = {}
  for (const [k, s] of Object.entries(isObj(v.titles) ? v.titles : {})) if (k && typeof s === 'string') titles[k] = s.slice(0, 200)
  return { closed, status, wait, titles }
}

// Folder order is the user's (array order). Layouts saved before manual
// ordering existed were shown alphabetically, so sort them once on load.
// Every write after that saves the flag, and the sort never runs again.
// Layouts saved before the filter menu have no `view`: they get the defaults.
export function normalize(v) {
  if (!v || typeof v !== 'object') return empty()
  let folders = Array.isArray(v.folders) ? v.folders.filter(f => f && typeof f.id === 'string' && typeof f.name === 'string') : []
  if (v.foldersOrdered !== true) folders = [...folders].sort(byName)
  // Sujets view: chats closed with « Clore » (archived, listed under Clos).
  const marks = normalizeMarks(v, Array.isArray(v.closed) ? [...new Set(v.closed.filter(x => typeof x === 'string' && x))] : [])
  return {
    folders,
    placed: v.placed && typeof v.placed === 'object' ? v.placed : {},
    order: Array.isArray(v.order) ? v.order : [],
    pinned: Array.isArray(v.pinned) ? v.pinned.filter(x => typeof x === 'string') : [],
    closed: marks.closed,
    status: marks.status,
    wait: marks.wait,
    titles: marks.titles,
    collapsed: v.collapsed && typeof v.collapsed === 'object' ? v.collapsed : {},
    foldersOrdered: true,
    view: normalizeView(v.view)
  }
}

const newId = () => 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)

export function isDescendant(t, id, ancestor) {
  const byId = new Map(t.folders.map(f => [f.id, f]))
  for (let cur = byId.get(id), hops = 0; cur && hops < 1000; cur = byId.get(cur.parent), hops++) {
    if (cur.id === ancestor) return true
  }
  return false
}

const withoutGeneral = f => {
  const g = { ...f }
  delete g.generalSession
  return g
}

// Drop `sid` as general chat of every folder except `keep`.
function clearGeneralElsewhere(t, sid, keep) {
  if (!t.folders.some(f => f.generalSession === sid && f.id !== keep)) return t
  return { ...t, folders: t.folders.map(f => (f.generalSession === sid && f.id !== keep ? withoutGeneral(f) : f)) }
}

// Chat ids that are some folder's general chat (hidden from folder lists).
export function generalIds(t) {
  return new Set(t.folders.map(f => f.generalSession).filter(x => typeof x === 'string' && x))
}

// Which folders may carry a general chat. Root folders (companies) only for
// now; the rest of the code is generic, so widening this is the only change.
export const canHaveGeneral = f => !!f && !f.parent

// ── folder -> devbox directory (file explorer) ───────────────────────────────
// Slug of a folder name as used for directories: "Produit & dev" -> "produit-dev".
export function slugify(name) {
  return String(name || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// Root folders that do not map to ~/espaces/<slug of their name>.
const ROOT_DIR = { 'guyader-si-consulting': 'perso' }

// Directories to try for a folder, best first; the backend opens the first one
// that exists (and falls back to the home dir). A folder's own `path` field
// overrides the mapping; otherwise root = ~/espaces/<slug>, subfolder =
// <parent>/<slug> when it exists, else its parent's directory.
export function folderPathCandidates(t, fid) {
  const byId = new Map((t?.folders || []).map(f => [f.id, f]))
  const chain = []
  for (let cur = byId.get(fid), hops = 0; cur && hops < 1000; cur = byId.get(cur.parent), hops++) chain.unshift(cur)
  if (!chain.length) return []
  // Start from the deepest folder carrying an explicit path (if any).
  let start = 0
  let base = null
  for (let i = chain.length - 1; i >= 0; i--) {
    if (typeof chain[i].path === 'string' && chain[i].path.trim()) {
      start = i
      base = chain[i].path.trim().replace(/\/+$/, '') || '/'
      break
    }
  }
  const out = []
  let cur
  if (base === null) {
    const slug = slugify(chain[0].name)
    cur = '~/espaces/' + (ROOT_DIR[slug] || slug)
    start = 0
  } else cur = base
  out.push(cur)
  for (let i = start + 1; i < chain.length; i++) {
    const s = slugify(chain[i].name)
    if (s) {
      cur = cur + '/' + s
      out.push(cur)
    }
  }
  return out.reverse()
}

export const ops = {
  addFolder(t, parent, name, id = newId()) {
    const collapsed = { ...t.collapsed }
    if (parent) delete collapsed[parent]
    return { ...t, folders: [...t.folders, { id, name, parent: parent ?? null }], collapsed }
  },
  rename(t, id, name) {
    const clean = String(name || '').trim()
    if (!clean) return t
    return { ...t, folders: t.folders.map(f => (f.id === id ? { ...f, name: clean } : f)) }
  },
  // Children and chats move up to the deleted folder's parent — nothing is lost.
  deleteFolder(t, id) {
    const gone = t.folders.find(f => f.id === id)
    if (!gone) return t
    const up = gone.parent ?? null
    const placed = {}
    for (const [sid, fid] of Object.entries(t.placed)) {
      const next = fid === id ? up : fid
      if (next) placed[sid] = next
    }
    const collapsed = { ...t.collapsed }
    delete collapsed[id]
    return {
      ...t,
      folders: t.folders.filter(f => f.id !== id).map(f => (f.parent === id ? { ...f, parent: up } : f)),
      placed,
      collapsed
    }
  },
  // Refuses cycles: a folder can't move into itself or its own subtree.
  // Folder order = array order among siblings, so a moved folder goes last.
  moveFolder(t, id, parent) {
    parent = parent ?? null
    if (parent === id || (parent && isDescendant(t, parent, id))) return t
    const self = t.folders.find(f => f.id === id)
    if (!self) return t
    const collapsed = { ...t.collapsed }
    if (parent) delete collapsed[parent]
    return { ...t, folders: [...t.folders.filter(f => f.id !== id), { ...self, parent }], collapsed }
  },
  // Drop a folder before/after a sibling (taking that sibling's parent).
  placeFolder(t, id, targetId, pos) {
    if (id === targetId) return t
    const self = t.folders.find(f => f.id === id)
    const target = t.folders.find(f => f.id === targetId)
    if (!self || !target) return t
    if (pos === 'into') return ops.moveFolder(t, id, targetId)
    const parent = target.parent ?? null
    if (parent && (parent === id || isDescendant(t, parent, id))) return t
    const rest = t.folders.filter(f => f.id !== id)
    const at = rest.findIndex(f => f.id === targetId) + (pos === 'after' ? 1 : 0)
    rest.splice(at, 0, { ...self, parent })
    return { ...t, folders: rest }
  },
  placeSession(t, sid, folder, beforeSid) {
    // A general chat moved out of its folder stops being that folder's general.
    t = clearGeneralElsewhere(t, sid, folder)
    const placed = { ...t.placed }
    if (folder) placed[sid] = folder
    else delete placed[sid]
    const order = t.order.filter(x => x !== sid)
    const at = beforeSid && beforeSid !== sid ? order.indexOf(beforeSid) : -1
    if (at >= 0) order.splice(at, 0, sid)
    else order.push(sid)
    return { ...t, placed, order }
  },
  forgetSession(t, sid) {
    t = clearGeneralElsewhere(t, sid, undefined)
    const pinned = (t.pinned || []).filter(x => x !== sid)
    const closed = (t.closed || []).filter(x => x !== sid)
    const marked = !!(t.status && sid in t.status) || !!(t.wait && sid in t.wait) || !!(t.titles && sid in t.titles)
    if (!(sid in t.placed) && !t.order.includes(sid) && pinned.length === (t.pinned || []).length && closed.length === (t.closed || []).length && !marked) return t
    const placed = { ...t.placed }
    delete placed[sid]
    const status = { ...(t.status || {}) }
    const wait = { ...(t.wait || {}) }
    const titles = { ...(t.titles || {}) }
    delete status[sid]
    delete wait[sid]
    delete titles[sid]
    return { ...t, placed, pinned, closed, status, wait, titles, order: t.order.filter(x => x !== sid) }
  },
  // Clore (Sujets view): the chat is archived by the caller and noted here; it
  // keeps its folder and pin, so Rouvrir puts it back where it was. The title
  // is kept in the shared layout (an archived chat is not listed any more).
  closeSession(t, sid, title) {
    if (!sid) return t
    const cur = t.closed || []
    const status = { ...(t.status || {}) }
    delete status[sid]
    const titles = typeof title === 'string' && title ? { ...(t.titles || {}), [sid]: title.slice(0, 200) } : t.titles || {}
    return { ...t, closed: [...cur.filter(x => x !== sid), sid], status, titles }
  },
  reopenSession(t, sid, status) {
    const cur = t.closed || []
    if (!cur.includes(sid) && !status) return t
    const titles = { ...(t.titles || {}) }
    delete titles[sid]
    const out = { ...t, closed: cur.filter(x => x !== sid), titles }
    return status ? ops.setStatus(out, sid, status) : out
  },
  // Grille: En cours / En veille. 'clos' goes through closeSession (the caller
  // archives the chat). En cours is the default, so it is not stored.
  setStatus(t, sid, status) {
    if (!sid) return t
    if (status === 'clos') return ops.closeSession(t, sid)
    if (status !== 'cours' && status !== 'veille') return t
    const next = { ...(t.status || {}) }
    if (status === 'cours') delete next[sid]
    else next[sid] = status
    const closed = (t.closed || []).filter(x => x !== sid)
    return { ...t, status: next, closed }
  },
  // Attente: who has the ball (free text) and an optional due date.
  setWait(t, sid, who, due) {
    const w = normalizeWait({ who, due })
    if (!sid || !w) return t
    return { ...t, wait: { ...(t.wait || {}), [sid]: w } }
  },
  clearWait(t, sid) {
    if (!t.wait || !(sid in t.wait)) return t
    const wait = { ...t.wait }
    delete wait[sid]
    return { ...t, wait }
  },
  // Pinned = a subject in progress: a pin mark on the row, the chat stays where
  // it is filed; the "Épinglées seulement" filter isolates them.
  togglePin(t, sid) {
    const cur = t.pinned || []
    return { ...t, pinned: cur.includes(sid) ? cur.filter(x => x !== sid) : [...cur, sid] }
  },
  toggle(t, id) {
    const collapsed = { ...t.collapsed }
    if (collapsed[id]) delete collapsed[id]
    else collapsed[id] = true
    return { ...t, collapsed }
  },
  setColor(t, id, color) {
    return {
      ...t,
      folders: t.folders.map(f => {
        if (f.id !== id) return f
        const next = { ...f }
        if (color) next.color = String(color)
        else delete next.color
        return next
      })
    }
  },
  // A folder's general chat: clicking the folder name opens it, and it leaves
  // the folder's chat list. Setting one also files the chat in that folder.
  // `sid` null/'' removes it (the chat stays filed in the folder).
  setGeneral(t, fid, sid) {
    if (!t.folders.some(f => f.id === fid)) return t
    const next = sid ? String(sid) : null
    let out = next ? ops.placeSession(t, next, fid) : t
    out = {
      ...out,
      folders: out.folders.map(f => {
        if (f.id === fid) {
          const g = { ...f }
          if (next) g.generalSession = next
          else delete g.generalSession
          return g
        }
        return next && f.generalSession === next ? withoutGeneral(f) : f
      })
    }
    return out
  },
  setView(t, patch) {
    return { ...t, view: normalizeView({ ...normalizeView(t.view), ...patch }) }
  },
  // Filters and ordering go back to defaults. The layout itself is untouched.
  resetView(t) {
    return { ...t, view: { ...DEFAULT_VIEW } }
  },
  // Close every folder and Unsorted.
  collapseAll(t) {
    const collapsed = { ...t.collapsed, __unsorted: true }
    for (const f of t.folders) collapsed[f.id] = true
    return { ...t, collapsed }
  }
}

// ── derived views (pure, exported for tests) ─────────────────────────────────

// Ancestor chain of a folder, nearest first. Stops at the first revisit: a
// forged parent cycle (normalize breaks them on load; ops refuse them) would
// otherwise revisit until the hop cap and multiply folderActivity counts
// (est-vssmr). The hop cap stays as a second guard for pathological chains.
export function ancestorsOf(byId, fid) {
  const out = []
  const seen = new Set()
  for (let cur = byId.get(fid), hops = 0; cur && hops < 1000; cur = byId.get(cur.parent), hops++) {
    if (seen.has(cur.id)) break
    seen.add(cur.id)
    out.push(cur)
  }
  return out
}

// Per folder: how many chats anywhere beneath it are unread, and whether any
// was active recently. Feeds the badge on COLLAPSED folders.
export function folderActivity(t, rows) {
  const byId = new Map(t.folders.map(f => [f.id, f]))
  const out = new Map()
  for (const row of rows || []) {
    if (!row.unread && !row.is_active) continue
    const fid = t.placed[row.id]
    if (!fid || !byId.has(fid)) continue
    for (const f of ancestorsOf(byId, fid)) {
      const a = out.get(f.id) || { unread: 0, active: false }
      if (row.unread) a.unread++
      if (row.is_active) a.active = true
      out.set(f.id, a)
    }
  }
  return out
}

// Filter: a chat matches on its title/preview or on any enclosing folder's
// name. Folders stay visible when they match or hold a match.
export function filterView(t, rows, query) {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return null
  const byId = new Map(t.folders.map(f => [f.id, f]))
  const hit = s => String(s || '').toLowerCase().includes(q)
  const folders = new Set()
  const chats = new Set()
  for (const f of t.folders) {
    if (hit(f.name)) ancestorsOf(byId, f.id).forEach(a => folders.add(a.id))
  }
  for (const row of rows || []) {
    const fid = t.placed[row.id]
    const chain = fid && byId.has(fid) ? ancestorsOf(byId, fid) : []
    if (hit(row.title) || hit(row.preview) || chain.some(f => hit(f.name))) {
      chats.add(row.id)
      chain.forEach(f => folders.add(f.id))
    }
  }
  return { folders, chats }
}

const profileKey = p => String(p || '').trim() || 'default'

// True when any filter narrows the rows. Ordering is not a filter.
export const viewFilters = view => {
  const v = normalizeView(view)
  return v.unreadOnly || v.pinnedOnly || v.status !== 'all' || v.profile !== 'all'
}

export const viewIsDefault = view => {
  const v = normalizeView(view)
  return Object.keys(DEFAULT_VIEW).every(k => v[k] === DEFAULT_VIEW[k])
}

// The rows the view options let through. Status words match the badges:
// unread = the green dot (row.unread), working = the accent dot (row.is_active).
export function applyView(rows, view, currentProfile) {
  const v = normalizeView(view)
  const here = profileKey(currentProfile)
  return (rows || []).filter(row => {
    if (v.unreadOnly && !row.unread) return false
    if (v.status === 'unread' && !row.unread) return false
    if (v.status === 'working' && !row.is_active) return false
    if (v.profile === 'current' && profileKey(row.profile) !== here) return false
    return true
  })
}

// Text filter + view filters combined, in filterView's shape (null = show
// everything). While a view filter is set, a folder shows only when it holds
// a surviving chat.
export function narrowView(t, rows, query, view, currentProfile) {
  const textView = filterView(t, rows, query)
  if (!viewFilters(view)) return textView
  const byId = new Map(t.folders.map(f => [f.id, f]))
  const folders = new Set()
  const chats = new Set()
  // Pinned = "sujet en cours": the mark stays on the chat where it is filed;
  // this filter isolates them, keeping their folders.
  const pinned = normalizeView(view).pinnedOnly ? new Set(t.pinned || []) : null
  for (const row of applyView(rows, view, currentProfile)) {
    if (textView && !textView.chats.has(row.id)) continue
    if (pinned && !pinned.has(row.id)) continue
    chats.add(row.id)
    const fid = t.placed[row.id]
    if (fid && byId.has(fid)) ancestorsOf(byId, fid).forEach(f => folders.add(f.id))
  }
  return { folders, chats }
}

// The rows of one list that the current view shows (view = narrowView's
// result; null shows everything). The ONE selector for "what is visible": the
// pane renders through it and Open all as tabs / the count read through it,
// so a folder never acts on chats it is not showing.
export function visibleRows(list, view) {
  return view ? (list || []).filter(r => view.chats.has(r.id)) : list || []
}

// Every visible chat beneath a folder, in display order (its own, then
// subfolders'). sessionsIn: folderId → ordered rows; childFolders: folderId →
// child folders.
export function chatsBeneath(fid, sessionsIn, childFolders, view) {
  return [
    ...visibleRows(sessionsIn.get(fid), view),
    ...(childFolders.get(fid) || []).flatMap(c => chatsBeneath(c.id, sessionsIn, childFolders, view))
  ]
}

// Filter menu's Collapse all. While any filter (text box or view filter) is
// set, surviving folders are forced open to show matches, so collapsing would
// do nothing visible: the item is disabled and its label says why (label text,
// not a tooltip, so keyboard and screen-reader users get the reason too).
export function collapseAllItem({ filtering, empty, collapse }) {
  return filtering
    ? { label: 'Collapse all (clear filters to collapse)', icon: 'collapse-all', disabled: true, onSelect: () => {} }
    : { label: 'Collapse all', icon: 'collapse-all', disabled: !!empty, onSelect: collapse }
}

const recency = r => r.last_active || r.started_at || 0

// Chats inside one folder: Manual = the dragged order (unplaced ones newest
// first), Most recent = newest activity first.
export function orderRows(list, order, mode) {
  const rank = new Map((order || []).map((sid, i) => [sid, i]))
  return [...list].sort((a, b) =>
    mode === 'recent'
      ? recency(b) - recency(a)
      : (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || recency(b) - recency(a)
  )
}

// ── row click: core's Sessions gesture language, pinned-pane subset ─────────
// Core (session-row-gesture.ts): ⌥⇧ archive, ⌘/⌃⇧ new window, ⌘/⌃ new tab,
// ⇧ pin/unpin, plain click resumes. Archive and new window stay core-only, so
// those combinations do what they did here before (open / new tab). The only
// new gesture is a bare ⇧-click, which unpins a pinned row.
export function pinnedRowClick({ altKey, ctrlKey, metaKey, shiftKey }) {
  if (altKey && shiftKey) return 'open'
  if (metaKey || ctrlKey) return 'tab'
  if (shiftKey) return 'unpin'
  return 'open'
}

// `open(intent)` opens the chat. `unpin()` is the menu's Unpin handler.
// Returns the action taken.
export function handlePinnedRowClick(e, { open, unpin }) {
  const action = pinnedRowClick(e)
  if (action === 'unpin') {
    e.preventDefault?.() // no text selection, nothing else fires
    e.stopPropagation?.()
    unpin()
  } else open(action === 'tab' ? 'tab' : undefined)
  return action
}

// The chat's ⋯ and right-click menu. `act` carries the handlers; `act.unpin`
// is also what the ⇧-click gesture calls.
export function chatMenuItems(row, { fid, flat, canUnpin, act }) {
  return [
    { label: 'Open', icon: 'go-to-file', onSelect: () => act.open() },
    { label: 'Open in new tab', icon: 'split-horizontal', onSelect: () => act.open('tab') },
    { label: 'Open in new window', icon: 'link-external', onSelect: () => act.open('window') },
    '-',
    { label: act.isPinned ? 'Désépingler' : 'Épingler', icon: act.isPinned ? 'pinned' : 'pin', onSelect: act.togglePin },
    { label: 'Rename', icon: 'edit', onSelect: act.rename },
    // #full
    { label: row.unread ? 'Mark as read' : 'Mark as unread', icon: row.unread ? 'mail-read' : 'mail', onSelect: act.toggleRead },
    // #end
    { label: 'Copy session ID', icon: 'copy', onSelect: act.copyId },
    '-',
    { header: 'Move to' },
    { label: 'Unsorted', icon: 'inbox', disabled: fid === ROOT, onSelect: () => act.place(ROOT) },
    ...flat.map(({ f, depth: d }) => ({
      label: f.name,
      icon: 'folder',
      indent: d,
      disabled: f.id === fid,
      onSelect: () => act.place(f.id)
    })),
    '-',
    { label: 'Archiver', icon: 'archive', onSelect: act.archive },
    '-',
    { label: 'Delete…', icon: 'trash', destructive: true, onSelect: act.del }
  ]
}

// ── export / import ──────────────────────────────────────────────────────────

const EXPORT_TAG = 'pinned-folders/layout@1'

export function exportLayout(t) {
  const { folders, placed, order } = t
  return JSON.stringify({ format: EXPORT_TAG, folders, placed, order }, null, 2)
}

// Throws with a readable message on anything that isn't an exported layout.
export function importLayout(text) {
  let v
  try {
    v = JSON.parse(String(text || ''))
  } catch {
    throw new Error('That is not valid JSON.')
  }
  if (!v || v.format !== EXPORT_TAG) throw new Error('That is not a Pinned folders layout export.')
  if (!Array.isArray(v.folders)) throw new Error('The layout has no folder list.')
  const folders = v.folders
    .filter(f => f && typeof f.id === 'string' && typeof f.name === 'string')
    .map(f => ({ id: f.id, name: f.name, parent: typeof f.parent === 'string' ? f.parent : null, ...(typeof f.color === 'string' ? { color: f.color } : {}), ...(typeof f.generalSession === 'string' && f.generalSession ? { generalSession: f.generalSession } : {}), ...(typeof f.path === 'string' && f.path.trim() ? { path: f.path.trim() } : {}) }))
  const ids = new Set(folders.map(f => f.id))
  for (const f of folders) if (f.parent && !ids.has(f.parent)) f.parent = null
  // Break any cycle a hand-edited file might carry.
  for (const f of folders) {
    const seen = new Set()
    for (let cur = f; cur?.parent; cur = folders.find(x => x.id === cur.parent)) {
      if (seen.has(cur.id)) {
        f.parent = null
        break
      }
      seen.add(cur.id)
    }
  }
  const placed = {}
  for (const [sid, fid] of Object.entries(v.placed && typeof v.placed === 'object' ? v.placed : {})) {
    if (typeof fid === 'string' && ids.has(fid)) placed[sid] = fid
  }
  const order = Array.isArray(v.order) ? v.order.filter(x => typeof x === 'string') : []
  return { folders, placed, order, collapsed: {}, foldersOrdered: true }
}

// Folder id for a chat, falling back to Unsorted when its folder was deleted.
export function folderOf(t, ids, sid) {
  const fid = t.placed[sid]
  return fid && ids.has(fid) ? fid : ROOT
}

const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })

// ── Sujets view (v0.7.0): pure helpers, exported for tests ──────────────────
// One flat list of chats sorted by last activity, grouped by date, filtered by
// company (root folder) and text. Company = root folder of the chat's folder;
// activity = the folder it is filed in when that is not the root itself.

// Default company colors (maquette v6) when a root folder has no color of its own.
const ORG_COLORS = { apoleos: '#6E78E6', geeis: '#34B37A', tendr: '#1BB3C7', perso: '#9A9AA2', 'guyader-si-consulting': '#D08A34', panorama: '#D94FA8' }

export function orgColor(f) {
  if (!f) return null
  if (typeof f.color === 'string' && f.color) return f.color
  return ORG_COLORS[slugify(f.name)] || null
}

// Two-letter tag for the General buttons: "GEEIS+" -> "G+", "Apoleos" -> "AP".
export function orgShort(name) {
  const n = String(name || '').trim()
  if (n.includes('+')) return (n[0] || '').toUpperCase() + '+'
  return slugify(n).replace(/-/g, '').slice(0, 2).toUpperCase()
}

// Company name for the sub-line: long names keep their first two words.
export function orgLabel(name) {
  const w = String(name || '').trim().split(/\s+/)
  return w.length > 2 ? w.slice(0, 2).join(' ') : w.join(' ')
}

// A chat the Sujets list shows: not archived, not a sub-session, not cron.
export function isSubjectRow(row) {
  return !!row && !row.archived && !row.parent_session_id && row.source !== 'cron'
}

// Rows -> subjects, newest activity first. General chats are in the list too
// (v0.7.1), flagged `general`, and filed under their company.
export function subjectRows(t, rows) {
  const byId = new Map((t.folders || []).map(f => [f.id, f]))
  const generals = generalIds(t)
  const pinned = new Set(t.pinned || [])
  const out = []
  for (const row of rows || []) {
    if (!isSubjectRow(row)) continue
    const general = generals.has(row.id)
    const genOf = general ? (t.folders || []).find(f => f.generalSession === row.id) : null
    const fid = genOf ? genOf.id : t.placed?.[row.id]
    const chain = fid && byId.has(fid) ? ancestorsOf(byId, fid) : []
    const org = chain.length ? chain[chain.length - 1] : null
    const activity = chain.length > 1 ? chain[0].name : ''
    out.push({ id: row.id, row, org, orgId: org ? org.id : null, activity, unsorted: !org, pinned: pinned.has(row.id), general, ms: recencyMs(row) })
  }
  return out.sort((a, b) => b.ms - a.ms)
}

export const subjectTitle = s => s.row.title || s.row.preview || 'Sans titre'

// Company filter (ids of root folders; empty = all) and text query on the
// title and the activity.
export function filterSubjects(list, { orgs, query } = {}) {
  const sel = orgs instanceof Set ? orgs : new Set(orgs || [])
  const q = String(query || '').trim().toLowerCase()
  return (list || []).filter(s => {
    if (sel.size && !(s.orgId && sel.has(s.orgId))) return false
    if (q && !(subjectTitle(s) + ' ' + s.activity).toLowerCase().includes(q)) return false
    return true
  })
}

// Company button click: plain click = only this company (again on the only
// active one = no filter); Ctrl/⌘-click adds or removes it.
export function toggleOrgFilter(selected, id, multi) {
  const cur = [...(selected || [])]
  if (multi) return cur.includes(id) ? cur.filter(x => x !== id) : [...cur, id]
  return cur.length === 1 && cur[0] === id ? [] : [id]
}

// Subjects per company (General chats not counted).
export function orgCounts(list) {
  const m = new Map()
  for (const s of list || []) if (s.orgId && !s.general) m.set(s.orgId, (m.get(s.orgId) || 0) + 1)
  return m
}

const dayStart = ms => {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export const DATE_GROUPS = [
  { key: 'today', label: 'Aujourd’hui', limit: Infinity },
  { key: 'yesterday', label: 'Hier', limit: Infinity },
  { key: 'week', label: 'Cette semaine', limit: Infinity },
  { key: 'month', label: 'Ce mois-ci', limit: 5 },
  { key: 'older', label: 'Plus ancien', limit: 0 }
]

// Calendar days between the chat and the current time (local): 0 today, 1 yesterday, <7 this
// week, <31 this month, else older.
export function dateBucket(ms, now) {
  const d = Math.round((dayStart(now) - dayStart(ms)) / 86400000)
  return d < 1 ? 'today' : d < 2 ? 'yesterday' : d < 7 ? 'week' : d < 31 ? 'month' : 'older'
}

// Right-hand time of a row: hour today, "hier", weekday this week, else date.
export function timeLabel(ms, now) {
  const b = dateBucket(ms, now)
  const d = new Date(ms)
  if (b === 'today') return d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })
  if (b === 'yesterday') return 'hier'
  if (b === 'week') return d.toLocaleDateString('fr-FR', { weekday: 'short' })
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })
}

// Non-empty date groups in display order, each with its own cut: "Ce mois-ci"
// shows 5 rows then "+ N autres", "Plus ancien" starts folded.
export function groupSubjects(list, now) {
  const by = new Map(DATE_GROUPS.map(g => [g.key, []]))
  for (const s of list || []) by.get(dateBucket(s.ms, now)).push(s)
  return DATE_GROUPS.filter(g => by.get(g.key).length).map(g => ({ ...g, rows: by.get(g.key) }))
}

// The rows a group shows, and how many it keeps behind "+ N autres".
export function shownInGroup(group, open) {
  const shown = open ? group.rows : group.rows.slice(0, group.limit)
  return { shown, hidden: group.rows.length - shown.length }
}

// Closed chats still archived (a chat un-archived elsewhere is back in the
// list and leaves this section), most recently closed first.
export function closedList(t, liveIds) {
  const live = liveIds instanceof Set ? liveIds : new Set(liveIds || [])
  return [...(t.closed || [])].filter(id => !live.has(id)).reverse()
}

// ── Grille (v0.8.0): pure helpers, exported for tests ───────────────────────
// Columns = companies (root folders, layout order), rows = En cours / En veille
// / Clos. One card = one chat. A chat with no status is En cours; Clos = the
// `closed` list (archived). A live chat still listed in `closed` (un-archived
// elsewhere) is back in the list, so it shows as open.
export const GRID_ROWS = [
  { key: 'cours', label: 'En cours' },
  { key: 'veille', label: 'En veille' },
  { key: 'clos', label: 'Clos' }
]

export const openStatus = (t, sid) => (t.status && t.status[sid] === 'veille' ? 'veille' : 'cours')

const pad2 = n => String(n).padStart(2, '0')
export function dayKey(ms) {
  const d = new Date(ms)
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

// The wait mark turns red once its date is past (the day itself is not late).
export const waitLate = (w, now) => !!(w && w.due && w.due < dayKey(now))

// Pill text: a first name or initials. « David » -> David, « Stéphane et
// David » -> SD, « Bureau Veritas » -> BV, « Fayat (Grégory Jacquet) » -> Fayat.
export function waitShort(who) {
  const base = String(who || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim()
  if (!base) return ''
  const initial = s => (s.replace(/^[^A-Za-zÀ-ÿ0-9]+/, '')[0] || '').toUpperCase()
  const parts = base.split(/\s*(?:,|&|\+|\bet\b)\s*/i).filter(Boolean)
  if (parts.length > 1) return parts.map(p => initial(p)).join('').slice(0, 3)
  const words = base.split(' ').map(w => w.replace(/^(l|d)['’]/i, '')).filter(w => w && !/^(de|du|des|la|le|les)$/i.test(w))
  if (words.length === 1) {
    const w = words[0]
    const cap = w[0] ? w[0].toUpperCase() + w.slice(1) : w
    if (cap.length <= 12) return cap
    return (cap.match(/[A-ZÀ-Ý]/g) || [cap[0]]).join('').slice(0, 3)
  }
  return words.map(initial).join('').slice(0, 3)
}

export function dueLabel(due) {
  if (!due) return ''
  const [y, m, d] = due.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })
}

// Hover text of the pill (the only place the detail shows).
export function waitDetail(w, now) {
  if (!w) return ''
  const who = 'En attente chez ' + w.who
  if (!w.due) return who
  return who + (waitLate(w, now) ? ' · date passée : ' : ' · pour le ') + dueLabel(w.due)
}

// Column order of the grid (slugs of root folder names); unknown companies
// follow in layout order.
export const GRID_ORDER = ['apoleos', 'geeis', 'tendr', 'perso', 'guyader-si-consulting', 'panorama']
const gridRank = f => {
  const i = GRID_ORDER.indexOf(slugify(f.name))
  return i < 0 ? GRID_ORDER.length : i
}

export function gridModel(t, rows, extraTitles = {}) {
  const folders = t.folders || []
  const byId = new Map(folders.map(f => [f.id, f]))
  const roots = folders
    .filter(f => !f.parent || !byId.has(f.parent))
    .map((f, i) => ({ f, i }))
    .sort((a, b) => gridRank(a.f) - gridRank(b.f) || a.i - b.i)
    .map(x => x.f)
  const mk = (id, org, name) => ({ id, org, name, color: org ? orgColor(org) : null, cells: { cours: [], veille: [], clos: [] }, empty: true })
  const cols = roots.map(f => mk(f.id, f, f.name))
  const colOf = new Map(cols.map(c => [c.id, c]))
  const unsorted = mk('__unsorted', null, 'À ranger')
  const wait = t.wait || {}
  const live = new Set()
  for (const s of subjectRows(t, rows)) {
    live.add(s.id)
    const col = (s.orgId && colOf.get(s.orgId)) || unsorted
    const status = openStatus(t, s.id)
    col.cells[status].push({ id: s.id, title: subjectTitle(s), row: s.row, status, wait: wait[s.id] || null, general: s.general, colId: col.id })
  }
  for (const id of closedList(t, live)) {
    const fid = t.placed?.[id]
    const chain = fid && byId.has(fid) ? ancestorsOf(byId, fid) : []
    const org = chain.length ? chain[chain.length - 1] : null
    const col = (org && colOf.get(org.id)) || unsorted
    const meta = extraTitles[id] || {}
    col.cells.clos.push({ id, title: (t.titles && t.titles[id]) || meta.title || 'Conversation close', row: null, profile: meta.profile || null, status: 'clos', wait: null, closed: true, colId: col.id })
  }
  const all = [...cols, unsorted]
  for (const c of all) c.empty = !c.cells.cours.length && !c.cells.veille.length
  // « À ranger » only shows when it holds something.
  return all.filter(c => c !== unsorted || c.cells.cours.length || c.cells.veille.length || c.cells.clos.length)
}

// Sidebar list grouped by status (a company folded out of the grid).
export function groupByStatus(t, list) {
  const by = { cours: [], veille: [] }
  for (const s of list || []) by[openStatus(t, s.id)].push(s)
  return GRID_ROWS.filter(g => g.key !== 'clos' && by[g.key].length).map(g => ({ key: g.key, label: g.label, limit: Infinity, rows: by[g.key] }))
}

// ── pinned rows: the backend's own pinned flag, all profiles ─────────────────
// limit=0 + include_pinned back-fill = exactly the pinned rows, nothing else.

// #full
// ── unpin ────────────────────────────────────────────────────────────────────
// Core has no plugin door for unpin. Unpinning takes three steps:
//  1. PATCH the durable flag (the same request core sends).
//  2. Scrub the id from core's localStorage pin list. That list is the copy
//     core's pin-sync pushes back as pinned=true when the row next loads.
//  3. Ping the sessions channel so core refreshes and its own pull drops the
//     in-memory pin.
// A tombstone keeps step 2 applied until the server confirms the unpin, and
// is dropped if the user re-pins the chat in core later.

const CORE_PIN_KEY = 'hermes.desktop.pinnedSessions'
const TOMBSTONE_MS = 60_000
const tombstones = new Map() // pinId -> unpinned-at

export function pinIdsOf(row) {
  return [row.id, row._lineage_root_id].filter(Boolean)
}

export function scrubCorePins(storage, ids) {
  if (!ids.size) return 0
  let changed = 0
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i)
    if (key !== CORE_PIN_KEY && !key?.startsWith(CORE_PIN_KEY + '.remote.')) continue
    let list
    try {
      list = JSON.parse(storage.getItem(key))
    } catch {
      continue
    }
    if (!Array.isArray(list)) continue
    const next = list.filter(id => !ids.has(id))
    if (next.length !== list.length) {
      storage.setItem(key, JSON.stringify(next))
      changed++
    }
  }
  return changed
}

// Fresh tombstone: this page predates our PATCH. Old tombstone + pinned
// row: the user re-pinned it in core; honour that.
export function tombstoned(s, now) {
  const ids = pinIdsOf(s)
  const at = Math.max(0, ...ids.map(id => tombstones.get(id) || 0))
  if (!at) return false
  if (now - at < TOMBSTONE_MS) return true
  ids.forEach(id => tombstones.delete(id))
  return false
}

function scrubTombstones() {
  try {
    scrubCorePins(window.localStorage, new Set(tombstones.keys()))
  } catch {}
}

function pingCoreSessions() {
  try {
    const ch = new BroadcastChannel('hermes:sessions')
    ch.postMessage(1)
    ch.close()
  } catch {}
}

// The same PATCH core's own row menu sends (api/sessions.ts): title, pinned,
// unread, archived. The owning profile travels in the body so the write lands
// in that profile's state.db.
async function patchSession(row, body) {
  const bridge = window.hermesDesktop
  if (!bridge?.api) throw new Error('This Desktop build has no API bridge')
  const connectionId = host.activeConnectionId?.() || null
  const profile = row.profile || null
  await bridge.api({
    ...(connectionId ? { connectionId } : {}),
    ...(profile ? { profile } : {}),
    path: '/api/sessions/' + encodeURIComponent(row.id),
    method: 'PATCH',
    body: { ...body, ...(profile ? { profile } : {}) }
  })
  pingCoreSessions()
}

async function unpinRow(row) {
  await patchSession(row, { pinned: false })
  const now = Date.now()
  for (const id of pinIdsOf(row)) tombstones.set(id, now)
  scrubTombstones()
  pingCoreSessions()
}
// #end

// `sessionsHost` follows the pinAndJudge injectable pattern: the app passes the
// SDK host (default); tests inject a stub with or without sessions.pin.
export async function unpinPinnedRow(row, sessionsHost = host) {
  // #full
  // Full installs write the owning profile's backend directly and scrub the
  // legacy core pin cache; do not also send a second SDK pin mutation.
  await unpinRow(row)
  return
  // #end
  // The SDK verb writes core's pin store; core syncs it to the backend.
  // Older Desktop versions lack the verb, so never fall through to internals.
  if (typeof sessionsHost.sessions?.pin !== 'function') throw new Error('Update Hermes Desktop, or unpin this chat in Sessions (⋯ → Unpin).')
  await sessionsHost.sessions.pin(row.id, false)
}

// Unpin, then decide what happens to the chat's folder placement.
// `refresh()` re-reads the pinned rows and resolves to them (null on a failed
// read); `forget(id)` drops the row and its placement; `notifyError(err)`.
// Full build: the backend PATCH is a real ack, so placement is forgotten
// straight away. Catalog build: host.sessions.pin(id, false) resolves before
// core's backend write lands (it is fire-and-forget), so resolving proves
// nothing. Placement is forgotten only once a refreshed pinned list no longer
// contains the id (reconcile-on-read); if the backend keeps the pin, the chat
// stays in its original folder and order. Returns 'pruned' | 'kept' | 'failed'.
export async function unpinAndReconcile(row, { sessionsHost = host, refresh, forget, notifyError, reads = 3, sleep = ms => new Promise(r => setTimeout(r, ms)), gapMs = 1000 }) {
  try {
    await unpinPinnedRow(row, sessionsHost)
  } catch (err) {
    notifyError(err)
    await refresh()
    return 'failed'
  }
  // #full
  forget(row.id)
  return 'pruned'
  // #end
  for (let i = 0; i < reads; i++) {
    if (i) await sleep(gapMs)
    const rows = await refresh()
    if (Array.isArray(rows) && !rows.some(r => r.id === row.id)) {
      forget(row.id)
      return 'pruned'
    }
  }
  return 'kept'
}

// ── shared tree state (pane + auto-pin write through one door) ───────────────

const bus = new Set()
const onBus = fn => (bus.add(fn), () => bus.delete(fn))
const emit = ev => bus.forEach(fn => { try { fn(ev) } catch {} })
const treeKey = connectionId => 'tree.' + (connectionId || 'local')
const loadTree = key => normalize(store.get(key, null))

export function mutateTree(key, fn) {
  const prev = loadTree(key)
  const next = fn(prev)
  if (next === prev) return
  store.set(key, next)
  emit({ type: 'tree', key, tree: next })
  schedulePush(key)
}

// ── server sync: the layout lives on the backend ─────────────────────────────
// Shared fields go to the server; collapse state and the view menu are
// per-app and never leave this machine.
const SYNC_MS = 4000
const PUSH_DELAY_MS = 400

export function sharedPart(t) {
  return { folders: t.folders, placed: t.placed, order: t.order, pinned: t.pinned || [], closed: t.closed || [], status: t.status || {}, wait: t.wait || {}, titles: t.titles || {}, foldersOrdered: true }
}

// Server layout + this app's local-only fields -> the tree to show.
export function adoptServer(local, server) {
  const n = normalize({ ...server, foldersOrdered: true })
  return { ...n, collapsed: local.collapsed, view: local.view }
}

const sync = { key: null, rev: null, timer: 0, pushing: false, dirty: false, available: null }

function schedulePush(key) {
  if (!rest || key !== sync.key || sync.available === false) return
  sync.dirty = true
  clearTimeout(sync.timer)
  sync.timer = setTimeout(() => pushNow(key), PUSH_DELAY_MS)
}

async function pushNow(key) {
  if (key !== sync.key || sync.pushing) return
  sync.pushing = true
  sync.dirty = false
  try {
    const res = await rest('/layout', { method: 'PUT', body: { layout: sharedPart(loadTree(key)), base: sync.rev } })
    if (key === sync.key && res && res.rev) sync.rev = res.rev
  } catch {
    // Conflict (someone else wrote) or transient failure: the server wins.
    await pullNow(key, true)
  } finally {
    sync.pushing = false
    if (sync.dirty && key === sync.key) schedulePush(key)
  }
}

async function pullNow(key, force = false) {
  if (!rest || key !== sync.key) return
  let res
  try {
    res = await rest('/layout')
    sync.available = true
  } catch (err) {
    // No backend half on this connection: stay local-only, quietly.
    if (sync.available === null) sync.available = false
    return
  }
  if (key !== sync.key || (!force && (sync.pushing || sync.dirty))) return
  if (!res || !res.layout) {
    // Empty server: seed it with what this app already has.
    const local = loadTree(key)
    if (local.folders.length || Object.keys(local.placed).length) {
      sync.rev = null
      schedulePush(key)
    }
    return
  }
  if (res.rev === sync.rev && !force) return
  sync.rev = res.rev
  const next = adoptServer(loadTree(key), res.layout)
  store.set(key, next)
  emit({ type: 'tree', key, tree: next })
}

const syncUsers = new Map() // key -> { n, stop }: the sidebar and the Grille tab share one loop

function acquireSync(key) {
  const cur = syncUsers.get(key)
  if (cur) {
    cur.n++
  } else {
    sync.key = key
    sync.rev = null
    sync.dirty = false
    sync.available = null
    let alive = true
    let timer = 0
    const tick = async () => {
      await pullNow(key)
      if (alive && sync.available !== false) timer = setTimeout(tick, SYNC_MS)
    }
    tick()
    syncUsers.set(key, { n: 1, stop: () => { alive = false; clearTimeout(timer) } })
  }
  return () => {
    const u = syncUsers.get(key)
    if (!u) return
    if (--u.n > 0) return
    u.stop()
    syncUsers.delete(key)
    if (sync.key === key) sync.key = null
  }
}

function useServerSync(key) {
  useEffect(() => {
    if (!rest) return
    return acquireSync(key)
  }, [key])
}

// #full
// ── auto-pin: chats YOU start in the composer ────────────────────────────────
// The composer middleware fires only for text typed in this app. Agents,
// workflows and cron never pass through it. On each send, the plugin resolves
// the focused chat's row. The chat is auto-pinned when it is a desktop chat
// born while this app watched it: its started_at is not older than when the
// chat first came into focus here. That excludes old chats you reopen. Every
// chat is judged only after a successful pin (or a non-fresh verdict), so
// unpinning an auto-pinned chat is final but failed PATCHes can retry.

const firstSeen = new Map() // stored id -> ms first focused in this run
const SEEN_SLACK_MS = 10_000
const RESOLVE_MS = 60_000
const RESOLVE_EVERY_MS = 2000

export function isFreshUserChat(row, seenAt) {
  if (!row || row.hidden || row.pinned) return false
  if (row.source && row.source !== 'desktop') return false
  if (row.parent_session_id) return false
  const born = (row.started_at || 0) * 1000
  return born >= seenAt - SEEN_SLACK_MS
}

export function autoPinNext(row, seenAt, judgedIds, now, deadline) {
  if (now >= deadline) return 'timeout'
  if (!row) return 'wait'
  if (pinIdsOf(row).some(id => judgedIds.has(id))) return 'skip'
  return isFreshUserChat(row, seenAt) ? 'pin' : 'skip'
}

function judged() {
  return new Set(store.get('autoJudged', []))
}

export function markJudged(ids) {
  const list = [...judged(), ...ids.filter(Boolean)]
  store.set('autoJudged', [...new Set(list)].slice(-1000))
}

async function pinRow(row) {
  const bridge = window.hermesDesktop
  if (!bridge?.api) throw new Error('This Desktop build has no API bridge')
  const connectionId = host.activeConnectionId?.() || null
  const profile = row.profile || null
  await bridge.api({
    ...(connectionId ? { connectionId } : {}),
    ...(profile ? { profile } : {}),
    path: '/api/sessions/' + encodeURIComponent(row.id),
    method: 'PATCH',
    body: { pinned: true, ...(profile ? { profile } : {}) }
  })
  pinIdsOf(row).forEach(id => tombstones.delete(id))
  pingCoreSessions() // core's pin-sync adopts server pins it hasn't seen
}

export async function pinAndJudge(row, pin = pinRow, judge = markJudged) {
  await pin(row)
  judge(pinIdsOf(row))
}

async function resolveAndAutoPin(idAtSend, sentAt) {
  const deadline = sentAt + RESOLVE_MS
  let lastError = null
  while (true) {
    if (autoPinNext(null, sentAt, judged(), Date.now(), deadline) === 'timeout') {
      if (lastError) console.error('[pinned-folders] auto-pin failed', lastError)
      host.notify({ kind: 'error', title: 'Chat was not auto-pinned', message: 'Pin it from Sessions, or check the connection and send another message to retry.' })
      return
    }
    const id = idAtSend || host.state.focusedStoredSessionId.get()
    if (id) {
      if (judged().has(id)) return
      const res = await host.listPersistedSessions(null, { profile: 'all', limit: 100 }).catch(() => null)
      const row = (res?.sessions || []).find(s => s.id === id || s._lineage_root_id === id)
      const next = autoPinNext(row, firstSeen.get(id) ?? sentAt, judged(), Date.now(), deadline)
      if (next === 'skip') {
        if (row) markJudged(pinIdsOf(row))
        return
      }
      if (next === 'pin') {
        try {
          await pinAndJudge(row)
        } catch (err) {
          lastError = err // leave autoJudged untouched; retry until the deadline
          await new Promise(r => setTimeout(r, RESOLVE_EVERY_MS))
          continue
        }
        const folder = store.get('autoFolder', null)
        const key = treeKey(host.state.connectionId.get())
        const ids = new Set(loadTree(key).folders.map(f => f.id))
        mutateTree(key, t => ops.placeSession(t, row.id, folder && ids.has(folder) ? folder : ROOT))
        emit({ type: 'rows' })
        return
      }
    }
    await new Promise(r => setTimeout(r, RESOLVE_EVERY_MS))
  }
}

function onUserSend(draft) {
  if (store.get('autoPin', true) && !String(draft?.text || '').trim().startsWith('/')) {
    const id = host.state.focusedStoredSessionId.get()
    resolveAndAutoPin(id, Date.now()).catch(err => console.error('[pinned-folders] auto-pin failed', err))
  }
  return draft
}
// #end

function usePinnedRows(scope) {
  const [state, setState] = useState({ rows: null, error: null })
  const refresh = useRef(() => {})

  useEffect(() => {
    let alive = true
    let timer = 0
    setState({ rows: null, error: null })

    const tick = async () => {
      clearTimeout(timer)
      let fresh = null
      try {
        const res = await host.listPersistedSessions(null, { profile: 'all', limit: 500 })
        const seen = new Set()
        const rows = (res?.sessions || []).filter(s => {
          if (s.archived || seen.has(s.id)) return false
          if (isWorkerRow(s)) return false
          seen.add(s.id)
          // #full
          if (tombstoned(s, Date.now())) return false
          // #end
          return true
        })
        // #full
        scrubTombstones()
        // #end
        if (alive) setState({ rows, error: null })
        fresh = rows
      } catch (err) {
        if (alive) setState(prev => ({ rows: prev.rows, error: String(err?.message || err) }))
      }
      let wait = POLL_MS
      // #full
      if (document.hidden) wait = POLL_HIDDEN_MS // page visibility is a DOM read: full build only
      // #end
      if (alive) timer = setTimeout(tick, wait)
      return fresh // this read's pinned rows (null if it failed): unpin reconciles on it
    }

    refresh.current = tick
    tick()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [scope])

  const dropRow = id =>
    setState(prev => ({ ...prev, rows: prev.rows ? prev.rows.filter(r => r.id !== id) : prev.rows }))
  // Optimistic edit (rename, read state); the next poll brings the truth.
  const patchRow = (id, fields) =>
    setState(prev => ({ ...prev, rows: prev.rows ? prev.rows.map(r => (r.id === id ? { ...r, ...fields } : r)) : prev.rows }))

  return { ...state, dropRow, patchRow, refresh: () => refresh.current() }
}

// #full
// ── hide core's flat Pinned section (DOM, opt-out toggle) ────────────────────

let hideObserver = null
let hideRaf = 0
const hiddenGroups = new Set()

function corePinnedGroups() {
  const label = String(translateNow('sidebar.pinned') || 'Pinned').trim().toLowerCase()
  const out = []
  document.querySelectorAll('[data-sidebar="group"]').forEach(group => {
    if (group.closest('[data-pinned-folders]')) return
    const text = group.firstElementChild?.querySelector('span.truncate')?.textContent
    if (text && text.trim().toLowerCase() === label) out.push(group)
  })
  return out
}

function syncHidden(on) {
  for (const g of [...hiddenGroups]) {
    if (!on || !g.isConnected) {
      g.style.display = ''
      hiddenGroups.delete(g)
    }
  }
  if (!on) return
  for (const g of corePinnedGroups()) {
    if (!hiddenGroups.has(g)) {
      g.style.display = 'none'
      hiddenGroups.add(g)
    }
  }
}

function applyHideCore(on) {
  hideObserver?.disconnect()
  hideObserver = null
  cancelAnimationFrame(hideRaf)
  hideRaf = 0
  syncHidden(on)
  if (!on) return
  hideObserver = new MutationObserver(() => {
    if (hideRaf) return
    hideRaf = requestAnimationFrame(() => {
      hideRaf = 0
      syncHidden(true)
    })
  })
  hideObserver.observe(document.body, { childList: true, subtree: true })
}
// #end

// ── UI ───────────────────────────────────────────────────────────────────────

const rowStyle = (depth, extra) => ({
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  minHeight: 28,
  paddingLeft: 4 + depth * 14,
  paddingRight: 2,
  borderRadius: 6,
  cursor: 'pointer',
  fontSize: '0.8125rem',
  userSelect: 'none',
  ...extra
})

const dropStyle = on => (on ? { boxShadow: 'inset 0 0 0 1px var(--theme-primary)' } : null)

function IconButton({ icon, title, onClick }) {
  return jsx('button', {
    type: 'button',
    title,
    'aria-label': title,
    className: 'text-(--ui-text-tertiary) hover:bg-(--ui-control-hover-background) hover:text-foreground',
    style: { display: 'grid', placeItems: 'center', width: 22, height: 22, borderRadius: 4, flexShrink: 0 },
    onClick: e => {
      e.stopPropagation()
      onClick?.(e)
    },
    children: jsx(Codicon, { name: icon, size: '0.875rem' })
  })
}

const DROPDOWN = { Item: DropdownMenuItem, Separator: DropdownMenuSeparator }
const CONTEXT = { Item: ContextMenuItem, Separator: ContextMenuSeparator, Sub: ContextMenuSub, SubTrigger: ContextMenuSubTrigger, SubContent: ContextMenuSubContent }

// One item list feeds both the ⋯ dropdown and the right-click menu.
// Item shapes: '-' | { header } | { swatches, value, onChange } | { label, icon, onSelect, … }
function menuChildren(items, kit) {
  return items.filter(Boolean).flatMap((it, i) => {
    if (it === '-') return jsx(kit.Separator, {}, 'sep' + i)
    // { submenu, icon, items }: a nested menu (right-click); the ⋯ dropdown
    // has no submenu kit and lists the items under a header instead.
    if (it.submenu) {
      if (!kit.Sub) return menuChildren([{ header: it.submenu }, ...it.items], kit)
      return jsxs(kit.Sub, {
        children: [
          jsxs(kit.SubTrigger, { children: [it.icon ? jsx(Codicon, { name: it.icon, size: '0.8125rem' }, 'i') : null, jsx('span', { children: it.submenu }, 'l')] }, 'tr'),
          jsx(kit.SubContent, { style: { maxHeight: '60vh', overflowY: 'auto' }, onClick: e => e.stopPropagation(), children: menuChildren(it.items, kit) }, 'c')
        ]
      }, 'sub' + i)
    }
    if (it.header)
      return jsx(
        'div',
        { style: { padding: '4px 8px 2px', fontSize: '0.6875rem' }, className: 'text-(--ui-text-tertiary)', children: it.header },
        'h' + i
      )
    if (it.swatches)
      return jsx(
        'div',
        {
          style: { padding: '4px 8px 6px', width: 176 },
          onClick: e => e.stopPropagation(),
          children: jsx(ColorSwatches, {
            swatches: PROFILE_SWATCHES,
            value: it.value || null,
            onChange: it.onChange,
            clearLabel: 'Default color'
          })
        },
        'sw' + i
      )
    return jsx(
      kit.Item,
      {
        disabled: it.disabled,
        variant: it.destructive ? 'destructive' : 'default',
        onSelect: it.onSelect,
        style: it.indent ? { paddingLeft: 8 + it.indent * 12 } : undefined,
        children: [
          it.icon ? jsx(Codicon, { name: it.icon, size: '0.8125rem' }, 'i') : null,
          jsx('span', { children: it.label }, 'l')
        ]
      },
      'm' + i
    )
  })
}

function RowMenu({ items, icon = 'ellipsis', label = 'Actions' }) {
  return jsxs(DropdownMenu, {
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsx('button', {
          type: 'button',
          'aria-label': label,
          title: label,
          className: 'text-(--ui-text-tertiary) hover:bg-(--ui-control-hover-background) hover:text-foreground',
          style: { display: 'grid', placeItems: 'center', width: 20, height: 20, borderRadius: 4, flexShrink: 0 },
          onClick: e => e.stopPropagation(),
          children: jsx(Codicon, { name: icon, size: '0.875rem' })
        })
      }),
      jsx(DropdownMenuContent, {
        align: 'end',
        style: { maxHeight: '60vh', overflowY: 'auto' },
        onClick: e => e.stopPropagation(),
        children: menuChildren(items, DROPDOWN)
      })
    ]
  })
}

// Right-click wrapper. A row's menu sets defaultPrevented on the event, so an
// enclosing wrapper (the list's empty-space menu) does not also open.
function WithContextMenu({ items, children }) {
  return jsxs(ContextMenu, {
    children: [
      jsx(ContextMenuTrigger, { asChild: true, children }),
      jsx(ContextMenuContent, {
        style: { maxHeight: '60vh', overflowY: 'auto' },
        onClick: e => e.stopPropagation(),
        children: menuChildren(items, CONTEXT)
      })
    ]
  })
}

function ImportDialog({ open, onOpenChange, onImport }) {
  const [text, setText] = useState('')
  const [error, setError] = useState(null)
  useEffect(() => {
    if (open) {
      setText('')
      setError(null)
    }
  }, [open])
  const submit = () => {
    try {
      onImport(importLayout(text))
      onOpenChange(false)
    } catch (err) {
      setError(String(err?.message || err))
    }
  }
  return jsx(Dialog, {
    open,
    onOpenChange,
    children: jsxs(DialogContent, {
      children: [
        jsxs(DialogHeader, {
          children: [
            jsx(DialogTitle, { children: 'Import folder layout' }, 't'),
            jsx(
              DialogDescription,
              { children: 'Paste a layout copied with "Export layout". It replaces the folders on this connection. Your pins are not changed.' },
              'd'
            )
          ]
        }, 'h'),
        jsx('textarea', {
          value: text,
          autoFocus: true,
          spellCheck: false,
          placeholder: '{ "format": "' + EXPORT_TAG + '", … }',
          onChange: e => setText(e.target.value),
          className: 'border border-(--ui-border) bg-transparent text-foreground',
          style: { width: '100%', minHeight: 160, borderRadius: 6, padding: 8, fontFamily: 'var(--font-mono, monospace)', fontSize: '0.75rem', resize: 'vertical' }
        }, 'ta'),
        error ? jsx('div', { className: 'text-destructive', style: { fontSize: '0.75rem' }, children: error }, 'err') : null,
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', onClick: () => onOpenChange(false), children: 'Cancel' }, 'c'),
            jsx(Button, { disabled: !text.trim(), onClick: submit, children: 'Replace layout' }, 'ok')
          ]
        }, 'f')
      ]
    })
  })
}

function NameInput({ initial, onDone }) {
  const ref = useRef(null)
  const done = useRef(false)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  const finish = value => {
    if (done.current) return
    done.current = true
    onDone(value)
  }
  return jsx(Input, {
    ref,
    defaultValue: initial,
    size: 'sm',
    style: { height: 22, fontSize: '0.8125rem', flex: 1, minWidth: 0 },
    onClick: e => e.stopPropagation(),
    onKeyDown: e => {
      e.stopPropagation()
      if (e.key === 'Enter') finish(e.currentTarget.value)
      if (e.key === 'Escape') finish(null)
    },
    onBlur: e => finish(e.currentTarget.value)
  })
}

// ── devbox file explorer ("Fichiers") ────────────────────────────────────────
// Everything goes through this plugin's backend (POST /fs/*, see
// dashboard/plugin_api.py): it confines access to the devbox home dir and
// refuses secrets. Opens as a main-area tab via host.openWorkspace.
const FILES_ID = 'pinned-folders:files'
let filesNonce = 0

export function openFiles(candidates, title) {
  if (!rest) return host.notifyError(new Error('No backend connection'), 'Impossible d’ouvrir les fichiers')
  if (typeof host.openWorkspace !== 'function') return host.notifyError(new Error('openWorkspace unavailable'), 'Cette version de Hermes ne sait pas ouvrir de panneau')
  const nonce = ++filesNonce
  try {
    host.openWorkspace(FILES_ID, {
      title: title ? 'Fichiers · ' + title : 'Fichiers',
      minWidth: '22rem',
      render: () => jsx(FilesPane, { candidates: candidates && candidates.length ? candidates : ['~'] }, 'files:' + nonce)
    })
  } catch (err) {
    host.notifyError(err, 'Impossible d’ouvrir les fichiers')
  }
}

// ctx.rest rejects with "<status>: <body>"; pull out the readable part.
export function errText(err) {
  const m = String(err?.message || err || '')
  const j = m.match(/\{[\s\S]*\}/)
  if (j) {
    try {
      const o = JSON.parse(j[0])
      if (o && typeof o.error === 'string') return o.error
    } catch {}
  }
  return m.replace(/^\d{3}:\s*/, '') || 'Erreur'
}
const errStatus = err => Number(String(err?.message || '').match(/^(\d{3})/)?.[1] || 0)

const fsCall = (name, body) => rest('/fs/' + name, { method: 'POST', body })

function toBase64(buf) {
  const b = new Uint8Array(buf)
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000))
  return btoa(s)
}
function fromBase64(b64, mime) {
  const bin = atob(b64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return new Blob([arr], { type: mime || 'application/octet-stream' })
}
const sizeLabel = n => (n < 1024 ? n + ' o' : n < 1048576 ? (n / 1024).toFixed(1).replace('.0', '') + ' Ko' : (n / 1048576).toFixed(1).replace('.0', '') + ' Mo')
const dateLabel = s => (s ? new Date(s * 1000).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' }) : '')
const joinPath = (dir, name) => (dir.endsWith('/') ? dir : dir + '/') + name

function iconFor(e) {
  if (e.type === 'dir') return 'folder'
  const n = e.name.toLowerCase()
  if (/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/.test(n)) return 'file-media'
  if (/\.pdf$/.test(n)) return 'file-pdf'
  if (/\.(zip|tar|gz|tgz|7z|rar)$/.test(n)) return 'file-zip'
  return 'file'
}

function FileNameDialog({ open, title, label, initial, confirm, onClose, onSubmit }) {
  const [value, setValue] = useState(initial || '')
  useEffect(() => {
    if (open) setValue(initial || '')
  }, [open, initial])
  const submit = () => {
    if (value.trim()) onSubmit(value.trim())
  }
  return jsx(Dialog, {
    open,
    onOpenChange: o => !o && onClose(),
    children: jsxs(DialogContent, {
      children: [
        jsx(DialogHeader, { children: jsx(DialogTitle, { children: title }) }, 'h'),
        jsx(Input, {
          value,
          autoFocus: true,
          'aria-label': label,
          placeholder: label,
          onChange: e => setValue(e.target.value),
          onKeyDown: e => {
            e.stopPropagation()
            if (e.key === 'Enter') submit()
          }
        }, 'i'),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', onClick: onClose, children: 'Annuler' }, 'c'),
            jsx(Button, { disabled: !value.trim(), onClick: submit, children: confirm }, 'ok')
          ]
        }, 'f')
      ]
    })
  })
}

function FilePreview({ file, onBack, onSaved, onError, onCopy, onDownload }) {
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  const [url, setUrl] = useState(null)
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let dead = false
    let objUrl = null
    setData(null)
    setErr(null)
    setEditing(false)
    fsCall('read', { path: file.path })
      .then(r => {
        if (dead) return
        if (r.kind === 'image' || r.kind === 'pdf') {
          objUrl = URL.createObjectURL(fromBase64(r.base64, r.mime))
          setUrl(objUrl)
        }
        setText(r.text || '')
        setData(r)
      })
      .catch(e => !dead && setErr(errText(e)))
    return () => {
      dead = true
      if (objUrl) URL.revokeObjectURL(objUrl)
    }
  }, [file.path])
  const save = async () => {
    setSaving(true)
    try {
      await fsCall('write', { path: file.path, text, overwrite: true })
      setData(d => ({ ...d, text, size: new Blob([text]).size }))
      setEditing(false)
      onSaved()
    } catch (e) {
      onError(e, 'Enregistrement impossible')
    }
    setSaving(false)
  }
  const body = err
    ? jsx('div', { className: 'text-destructive', style: { padding: 12, fontSize: '0.8125rem' }, children: err })
    : !data
      ? jsx('div', { className: 'text-(--ui-text-tertiary)', style: { padding: 12, fontSize: '0.8125rem' }, children: 'Chargement…' })
      : data.kind === 'image'
        ? jsx('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: 12, textAlign: 'center' }, children: jsx('img', { src: url, alt: file.name, style: { maxWidth: '100%' } }) })
        : data.kind === 'pdf'
          ? jsx('iframe', { src: url, title: file.name, style: { flex: 1, minHeight: 0, border: 0, width: '100%' } })
          : data.kind === 'binary'
            ? jsx('div', { className: 'text-(--ui-text-tertiary)', style: { padding: 12, fontSize: '0.8125rem' }, children: 'Fichier binaire (' + sizeLabel(data.size) + ') : pas d’aperçu. Utilisez « Télécharger ».' })
            : editing
              ? jsx('textarea', {
                  value: text,
                  spellCheck: false,
                  onChange: e => setText(e.target.value),
                  className: 'border border-(--ui-border) bg-transparent text-foreground',
                  style: { flex: 1, minHeight: 0, margin: 8, borderRadius: 6, padding: 8, fontFamily: 'var(--font-mono, monospace)', fontSize: '0.75rem', resize: 'none' }
                })
              : jsx('pre', {
                  style: { flex: 1, minHeight: 0, margin: 0, padding: 12, overflow: 'auto', fontFamily: 'var(--font-mono, monospace)', fontSize: '0.75rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word', userSelect: 'text' },
                  children: data.text
                })
  const canEdit = data?.kind === 'text' && !data.truncated
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 },
    children: [
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 6, padding: '6px 8px', flexShrink: 0 },
        children: [
          jsx(IconButton, { icon: 'arrow-left', title: 'Retour à la liste', onClick: onBack }, 'b'),
          jsx('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '0.8125rem' }, title: file.path, children: file.name }, 'n'),
          data?.truncated ? jsx('span', { className: 'text-(--ui-text-tertiary)', style: { fontSize: '0.75rem' }, children: 'Aperçu tronqué (2 Mo)' }, 'tr') : null,
          editing
            ? [
                jsx(Button, { size: 'sm', variant: 'ghost', onClick: () => (setText(data.text), setEditing(false)), children: 'Annuler' }, 'ca'),
                jsx(Button, { size: 'sm', disabled: saving, onClick: save, children: 'Enregistrer' }, 'sv')
              ]
            : [
                canEdit ? jsx(IconButton, { icon: 'edit', title: 'Modifier', onClick: () => setEditing(true) }, 'ed') : null,
                jsx(IconButton, { icon: 'copy', title: 'Copier le chemin', onClick: onCopy }, 'cp'),
                jsx(IconButton, { icon: 'cloud-download', title: 'Télécharger', onClick: onDownload }, 'dl')
              ]
        ]
      }, 'bar'),
      body
    ]
  })
}

function FilesPane({ candidates }) {
  const [listing, setListing] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [selected, setSelected] = useState(null)
  const [preview, setPreview] = useState(null)
  const [dialog, setDialog] = useState(null) // { kind: 'mkdir' | 'rename' | 'delete' | 'overwrite', ... }
  const inputRef = useRef(null)
  const linkRef = useRef(null)
  const dir = listing?.path

  const notifyErr = (err, title) => host.notifyError(new Error(errText(err)), title)
  const load = async (call, body) => {
    setLoading(true)
    setError(null)
    try {
      const r = await fsCall(call, body)
      setListing(r)
      setSelected(null)
    } catch (err) {
      setError(errText(err))
    }
    setLoading(false)
  }
  const go = path => {
    setPreview(null)
    return load('list', { path })
  }
  const refresh = () => (dir ? load('list', { path: dir }) : load('open', { candidates }))
  useEffect(() => {
    load('open', { candidates })
  }, [])

  const copyPath = path => {
    Promise.resolve(os?.writeClipboard?.(path)).then(ok => host.notify({ kind: ok === false ? 'error' : 'success', message: ok === false ? 'Copie impossible' : 'Chemin copié', durationMs: 1500 }))
  }
  const download = async e => {
    try {
      const r = await fsCall('download', { path: e.path })
      const a = linkRef.current
      const u = URL.createObjectURL(fromBase64(r.base64, r.mime))
      a.href = u
      a.download = r.name
      a.click()
      setTimeout(() => URL.revokeObjectURL(u), 10000)
    } catch (err) {
      notifyErr(err, 'Téléchargement impossible')
    }
  }
  const upload = async (file, overwrite) => {
    if (file.size > 25 * 1024 * 1024) return host.notifyError(new Error('25 Mo maximum'), 'Fichier trop volumineux')
    const path = joinPath(dir, file.name)
    try {
      await fsCall('write', { path, base64: toBase64(await file.arrayBuffer()), overwrite: !!overwrite })
      host.notify({ kind: 'success', message: file.name + ' envoyé', durationMs: 1800 })
      refresh()
    } catch (err) {
      if (errStatus(err) === 409) setDialog({ kind: 'overwrite', file })
      else notifyErr(err, 'Envoi impossible')
    }
  }
  const doMkdir = async name => {
    setDialog(null)
    try {
      await fsCall('mkdir', { path: joinPath(dir, name) })
      refresh()
    } catch (err) {
      notifyErr(err, 'Création impossible')
    }
  }
  const doRename = async (e, name) => {
    setDialog(null)
    try {
      await fsCall('rename', { path: e.path, new_name: name })
      if (preview?.path === e.path) setPreview(null)
      refresh()
    } catch (err) {
      notifyErr(err, 'Renommage impossible')
    }
  }
  const doDelete = async e => {
    try {
      await fsCall('delete', { path: e.path })
      if (preview?.path === e.path) setPreview(null)
      refresh()
    } catch (err) {
      notifyErr(err, 'Suppression impossible')
      throw err
    }
  }
  const open = e => {
    if (e.type === 'dir') go(e.path)
    else setPreview(e)
  }

  const entries = (listing?.entries || []).map(e => ({ ...e, path: joinPath(dir, e.name) }))
  const rel = listing ? listing.path.slice(listing.home.length).split('/').filter(Boolean) : []
  const crumbs = listing ? [{ label: '~', path: listing.home }, ...rel.map((s, i) => ({ label: s, path: listing.home + '/' + rel.slice(0, i + 1).join('/') }))] : []

  const menuFor = e => [
    { label: e.type === 'dir' ? 'Ouvrir' : 'Aperçu', icon: e.type === 'dir' ? 'folder-opened' : 'eye', onSelect: () => open(e) },
    ...(e.type === 'file' ? [{ label: 'Télécharger', icon: 'cloud-download', onSelect: () => download(e) }] : []),
    { label: 'Copier le chemin', icon: 'copy', onSelect: () => copyPath(e.path) },
    '-',
    { label: 'Renommer', icon: 'edit', onSelect: () => setDialog({ kind: 'rename', entry: e }) },
    { label: 'Supprimer', icon: 'trash', onSelect: () => setDialog({ kind: 'delete', entry: e }) }
  ]

  const row = e => {
    const sel = selected === e.name
    const el = jsxs('div', {
      role: 'button',
      className: 'hover:bg-(--ui-control-hover-background)' + (sel ? ' bg-(--ui-control-hover-background)' : ''),
      style: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px', cursor: 'pointer', fontSize: '0.8125rem' },
      onClick: () => setSelected(e.name),
      onDoubleClick: () => open(e),
      children: [
        jsx(Codicon, { name: iconFor(e), size: '0.875rem' }, 'i'),
        jsx('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: e.name, children: e.name }, 'n'),
        jsx('span', { className: 'text-(--ui-text-tertiary)', style: { width: 64, textAlign: 'right', fontSize: '0.75rem', flexShrink: 0 }, children: e.type === 'dir' ? '' : sizeLabel(e.size) }, 's'),
        jsx('span', { className: 'text-(--ui-text-tertiary)', style: { width: 112, textAlign: 'right', fontSize: '0.75rem', flexShrink: 0 }, children: dateLabel(e.mtime) }, 'd'),
        jsx(RowMenu, { items: menuFor(e) }, 'm')
      ]
    })
    return jsx(WithContextMenu, { items: menuFor(e), children: el }, e.name)
  }

  const toolbar = jsxs('div', {
    style: { display: 'flex', alignItems: 'center', gap: 4, padding: '6px 8px', flexShrink: 0 },
    children: [
      jsx(IconButton, { icon: 'arrow-up', title: 'Dossier parent', onClick: () => listing?.parent && go(listing.parent) }, 'up'),
      jsx('div', {
        style: { flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', flexWrap: 'wrap', fontSize: '0.8125rem' },
        children: crumbs.map((c, i) =>
          jsxs('span', {
            style: { display: 'inline-flex', alignItems: 'center' },
            children: [
              i ? jsx('span', { className: 'text-(--ui-text-tertiary)', style: { margin: '0 2px' }, children: '›' }, 'sep') : null,
              jsx('button', {
                type: 'button',
                className: 'hover:bg-(--ui-control-hover-background)' + (i === crumbs.length - 1 ? '' : ' text-(--ui-text-secondary)'),
                style: { padding: '1px 4px', borderRadius: 4 },
                onClick: () => go(c.path),
                children: c.label
              }, 'b')
            ]
          }, c.path)
        )
      }, 'crumbs'),
      jsx(IconButton, { icon: 'copy', title: 'Copier le chemin', onClick: () => dir && copyPath(dir) }, 'cp'),
      jsx(IconButton, { icon: 'refresh', title: 'Actualiser', onClick: refresh }, 'rf'),
      jsx(IconButton, { icon: 'new-folder', title: 'Nouveau dossier', onClick: () => setDialog({ kind: 'mkdir' }) }, 'nf'),
      jsx(IconButton, { icon: 'cloud-upload', title: 'Envoyer un fichier ici', onClick: () => inputRef.current?.click() }, 'up2'),
      jsx('input', {
        ref: inputRef,
        type: 'file',
        multiple: true,
        style: { display: 'none' },
        onChange: ev => {
          const files = [...ev.target.files]
          ev.target.value = ''
          files.forEach(f => upload(f, false))
        }
      }, 'file')
    ]
  })

  const list = error
    ? jsx('div', { className: 'text-destructive', style: { padding: 12, fontSize: '0.8125rem' }, children: error }, 'err')
    : jsxs('div', {
        style: { flex: 1, minHeight: 0, overflowY: 'auto' },
        children: [
          loading && !listing ? jsx('div', { className: 'text-(--ui-text-tertiary)', style: { padding: 12, fontSize: '0.8125rem' }, children: 'Chargement…' }, 'ld') : null,
          listing && !entries.length ? jsx('div', { className: 'text-(--ui-text-tertiary)', style: { padding: 12, fontSize: '0.8125rem' }, children: 'Dossier vide' }, 'em') : null,
          entries.map(row),
          listing?.truncated ? jsx('div', { className: 'text-(--ui-text-tertiary)', style: { padding: 8, fontSize: '0.75rem' }, children: 'Liste tronquée (5000 entrées)' }, 'tr') : null
        ]
      })

  const entryOf = dialog?.entry
  return jsxs('div', {
    style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
    children: [
      jsx('a', { ref: linkRef, style: { display: 'none' }, 'aria-hidden': true, tabIndex: -1 }, 'lnk'),
      preview
        ? jsx(FilePreview, { file: preview, onBack: () => setPreview(null), onSaved: refresh, onError: notifyErr, onCopy: () => copyPath(preview.path), onDownload: () => download(preview) }, 'pv')
        : [toolbar, list],
      jsx(FileNameDialog, { open: dialog?.kind === 'mkdir', title: 'Nouveau dossier', label: 'Nom du dossier', confirm: 'Créer', onClose: () => setDialog(null), onSubmit: doMkdir }, 'mk'),
      jsx(FileNameDialog, { open: dialog?.kind === 'rename', title: 'Renommer', label: 'Nouveau nom', initial: entryOf?.name, confirm: 'Renommer', onClose: () => setDialog(null), onSubmit: n => doRename(entryOf, n) }, 'rn'),
      jsx(ConfirmDialog, {
        open: dialog?.kind === 'delete',
        onClose: () => setDialog(null),
        onConfirm: () => doDelete(entryOf),
        title: entryOf?.type === 'dir' ? 'Supprimer ce dossier ?' : 'Supprimer ce fichier ?',
        description: `« ${entryOf?.name || ''} » ${entryOf?.type === 'dir' ? 'et tout son contenu seront supprimés' : 'sera supprimé'} définitivement de la devbox. Cette action est irréversible.`,
        confirmLabel: 'Supprimer',
        cancelLabel: 'Annuler',
        destructive: true
      }, 'del'),
      jsx(ConfirmDialog, {
        open: dialog?.kind === 'overwrite',
        onClose: () => setDialog(null),
        onConfirm: () => upload(dialog.file, true),
        title: 'Remplacer ce fichier ?',
        description: `« ${dialog?.file?.name || ''} » existe déjà dans ce dossier. Le remplacer ?`,
        confirmLabel: 'Remplacer',
        cancelLabel: 'Annuler',
        destructive: true
      }, 'ow')
    ]
  })
}

const NAV = [
  { icon: 'edit', label: 'Nouvelle session', run: () => host.newChat?.() },
  { icon: 'project', label: 'Grille des conversations', run: () => openGrid() },
  { icon: 'extensions', label: 'Capacités', run: () => host.navigate('/capabilities') },
  { icon: 'comment-discussion', label: 'Messagerie', run: () => host.navigate('/messaging') },
  { icon: 'files', label: 'Artefacts', run: () => host.navigate('/artifacts') },
  { icon: 'folder-opened', label: 'Fichiers', run: () => openFiles(['~']) },
  { icon: 'watch', label: 'Tâches planifiées', run: () => host.navigate('/cron') }
]

function NavList() {
  return jsx('div', {
    style: { padding: '6px 6px 4px', flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 1 },
    children: NAV.map(n =>
      jsxs('div', {
        role: 'button',
        className: 'hover:bg-(--ui-control-hover-background) text-(--ui-text-secondary)',
        style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 6, cursor: 'pointer', fontSize: '0.8125rem' },
        onClick: () => { try { n.run() } catch (e) { console.error('[pinned-folders] nav', e) } },
        children: [jsx(Codicon, { name: n.icon, size: '0.875rem' }, 'i'), jsx('span', { children: n.label }, 't')]
      }, n.label)
    )
  }, 'nav')
}

function PinnedPane({ onSwitch } = {}) {
  const connectionId = useValue(host.state.connectionId)
  const focused = useValue(host.state.focusedStoredSessionId)
  const key = treeKey(connectionId)

  const [tree, setTreeRaw] = useState(() => loadTree(key))
  useEffect(() => {
    setTreeRaw(loadTree(key))
    return onBus(ev => ev.type === 'tree' && ev.key === key && setTreeRaw(ev.tree))
  }, [key])
  const setTree = fn => mutateTree(key, fn)
  useServerSync(key)

  const { rows, error, dropRow, patchRow, refresh: refreshRows } = usePinnedRows(key)
  const [deleting, setDeleting] = useState(null) // chat row awaiting the delete confirm
  useEffect(() => onBus(ev => ev.type === 'rows' && refreshRows()), [key])
  const [editing, setEditing] = useState(null)
  // #full
  const [hideCore, setHideCore] = useState(() => store.get('hideCore', true))
  const [autoPin, setAutoPin] = useState(() => store.get('autoPin', true))
  const [autoFolder, setAutoFolder] = useState(() => store.get('autoFolder', null))
  const setAutoFolderPersist = id => {
    setAutoFolder(id)
    store.set('autoFolder', id)
  }
  // #end
  const [dropAt, setDropAt] = useState(null)
  const [query, setQuery] = useState('')
  const [importing, setImporting] = useState(false)
  const [showOld, setShowOld] = useState(false)
  const drag = useRef(null)

  const currentProfile = useValue(host.state.profile)
  const viewOpts = normalizeView(tree.view)
  const setView = patch => setTree(t => ops.setView(t, patch))

  const folderIds = useMemo(() => new Set(tree.folders.map(f => f.id)), [tree.folders])
  const view = useMemo(() => narrowView(tree, rows, query, tree.view, currentProfile), [tree, rows, query, currentProfile])
  const activity = useMemo(() => folderActivity(tree, rows), [tree, rows])

  const childFolders = useMemo(() => {
    const m = new Map()
    for (const f of tree.folders) {
      const p = f.parent && folderIds.has(f.parent) ? f.parent : ROOT
      if (!m.has(p)) m.set(p, [])
      m.get(p).push(f)
    }
    return m
  }, [tree.folders, folderIds])

  const generals = useMemo(() => generalIds(tree), [tree])
  const rowById = useMemo(() => new Map((rows || []).map(r => [r.id, r])), [rows])

  // Every chat filed directly in each folder, general chats included: the
  // "Conversation générale" menu picks from these.
  const filedIn = useMemo(() => {
    const m = new Map()
    for (const row of rows || []) {
      const fid = folderOf(tree, folderIds, row.id)
      if (!m.has(fid)) m.set(fid, [])
      m.get(fid).push(row)
    }
    return m
  }, [rows, tree, folderIds])

  const sessionsIn = useMemo(() => {
    const m = new Map()
    for (const row of rows || []) {
      if (generals.has(row.id) && tree.folders.some(f => f.generalSession === row.id && folderOf(tree, folderIds, row.id) === f.id)) continue
      const fid = folderOf(tree, folderIds, row.id)
      if (!m.has(fid)) m.set(fid, [])
      m.get(fid).push(row)
    }
    for (const [fid, list] of m) m.set(fid, orderRows(list, tree.order, viewOpts.order))
    return m
  }, [rows, tree, folderIds, viewOpts.order, generals])

  const countIn = id => chatsBeneath(id, sessionsIn, childFolders, view).length

  // Flattened folder list with depth, for "Move to…" menus.
  const flat = useMemo(() => {
    const out = []
    const walk = (parent, depth) => {
      for (const f of childFolders.get(parent) || []) {
        out.push({ f, depth })
        walk(f.id, depth + 1)
      }
    }
    walk(ROOT, 0)
    return out
  }, [childFolders])

  const newFolder = parent => {
    const id = newId()
    setQuery('')
    setTree(t => ops.addFolder(t, parent, 'New folder', id))
    setEditing(id)
  }

  let canUnpin = typeof host.sessions?.pin === 'function'
  // #full
  canUnpin = true // full build uses the backend PATCH, even on older Desktop
  // #end

  const openRow = (row, intent) =>
    host
      .openSession(row.id, { profile: row.profile || undefined, ...(intent ? { intent } : {}) })
      .catch(err => host.notifyError(err, 'Could not open that chat'))

  const copyId = async row => {
    const ok = await (os?.writeClipboard(row.id) ?? Promise.resolve(false))
    host.notify(ok ? { kind: 'success', message: 'Session ID copied', durationMs: 2000 } : { kind: 'error', message: 'The clipboard is not available here.' })
  }

  // session.delete is the gateway's own RPC (SDK: host.request). It refuses a
  // chat that is live in this app, and says so.
  const deleteRow = async row => {
    await host.request('session.delete', { session_id: row.id, ...(row.profile ? { profile: row.profile } : {}) })
    dropRow(row.id)
    setTree(t => ops.forgetSession(t, row.id))
    host.notify({ kind: 'success', message: 'Chat deleted', durationMs: 2000 })
    // #full
    pingCoreSessions()
    // #end
  }

  // Rename goes through this plugin's backend (dashboard/plugin_api.py, POST
  // /title), so it works in the catalog build too (no window bridge needed).
  const renameRow = (row, title) => {
    const next = String(title || '').trim()
    if (!next || next === row.title) return
    patchRow(row.id, { title: next })
    if (!rest) {
      host.notifyError(new Error('No backend connection'), 'Could not rename that chat')
      return
    }
    rest('/title', { method: 'POST', body: { session_id: row.id, title: next, ...(row.profile ? { profile: row.profile } : {}) } }).catch(err => {
      host.notifyError(err, 'Could not rename that chat')
      refreshRows()
    })
  }
  // #full

  const toggleRead = row => {
    const unread = !row.unread
    patchRow(row.id, { unread })
    if (!unread) ackStoredSessionId(row.id, row.profile)
    patchSession(row, { unread }).catch(err => {
      host.notifyError(err, unread ? 'Could not mark that chat unread' : 'Could not mark that chat read')
      refreshRows()
    })
  }

  // #end

  // Archive goes through this plugin's backend (POST /archive), so it works
  // in the catalog build too, like rename.
  const archiveRow = row => {
    if (!rest) {
      host.notifyError(new Error('No backend connection'), 'Impossible d’archiver cette conversation')
      return
    }
    dropRow(row.id)
    setTree(t => ops.forgetSession(t, row.id))
    rest('/archive', { method: 'POST', body: { session_id: row.id, archived: true, ...(row.profile ? { profile: row.profile } : {}) } })
      .then(() => host.notify({ kind: 'success', message: 'Conversation archivée', durationMs: 2000 }))
      .catch(err => {
        host.notifyError(err, 'Impossible d’archiver cette conversation')
        refreshRows()
      })
  }

  // Sequential on purpose: each open settles before the next tab is made.
  // Only the chats the folder shows (same selector as the render).
  const openAllAsTabs = async fid => {
    for (const row of chatsBeneath(fid, sessionsIn, childFolders, view)) await openRow(row, 'tab')
  }

  const exportToClipboard = async () => {
    const ok = await (os?.writeClipboard(exportLayout(tree)) ?? Promise.resolve(false))
    host.notify(
      ok
        ? { kind: 'success', title: 'Layout copied', message: 'Paste it into Import layout on another machine.' }
        : { kind: 'error', title: 'Could not copy the layout', message: 'The clipboard is not available here.' }
    )
  }

  const layoutItems = [
    { label: 'New folder', icon: 'new-folder', onSelect: () => newFolder(ROOT) },
    '-',
    { label: 'Export layout (copy JSON)', icon: 'export', onSelect: exportToClipboard },
    { label: 'Import layout…', icon: 'desktop-download', onSelect: () => setImporting(true) }
  ]

  // #full
  const toggleHideCore = () => {
    const next = !hideCore
    setHideCore(next)
    store.set('hideCore', next)
    applyHideCore(next)
  }
  // #end

  // ── drag and drop ──
  const dragProps = (kind, id) => ({
    draggable: editing == null,
    onDragStart: e => {
      drag.current = { kind, id }
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', id)
      e.stopPropagation()
    },
    onDragEnd: () => {
      drag.current = null
      setDropAt(null)
    }
  })

  const dropProps = (target, accept, commit) => ({
    onDragOver: e => {
      const d = drag.current
      if (!d || !accept(d)) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      if (dropAt !== target) setDropAt(target)
    },
    onDragLeave: e => {
      if (!e.currentTarget.contains(e.relatedTarget) && dropAt === target) setDropAt(null)
    },
    onDrop: e => {
      const d = drag.current
      drag.current = null
      setDropAt(null)
      if (!d || !accept(d)) return
      e.preventDefault()
      e.stopPropagation()
      commit(d)
    }
  })

  const intoFolder = fid =>
    dropProps(
      'f:' + (fid ?? 'root'),
      d => d.kind === 'session' || (d.id !== fid && !(fid && isDescendant(tree, fid, d.id))),
      d =>
        setTree(t =>
          d.kind === 'session' ? ops.placeSession(t, d.id, fid) : ops.moveFolder(t, d.id, fid)
        )
    )

  // Folder header drop: a chat always goes INTO the folder. A folder dropped
  // on the top quarter of the header goes before it, on the bottom quarter
  // after it, and in the middle into it.
  const zoneOf = (e, d) => {
    if (d.kind !== 'folder') return 'into'
    const r = e.currentTarget.getBoundingClientRect()
    const y = (e.clientY - r.top) / (r.height || 1)
    return y < 0.28 ? 'before' : y > 0.72 ? 'after' : 'into'
  }
  const canPlace = (d, fid, zone) => {
    if (d.kind === 'session') return true
    if (d.id === fid || isDescendant(tree, fid, d.id)) return false
    return true
  }
  const folderDrop = fid => ({
    onDragOver: e => {
      const d = drag.current
      if (!d) return
      const zone = zoneOf(e, d)
      if (!canPlace(d, fid, zone)) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      const target = 'f:' + fid + ':' + zone
      if (dropAt !== target) setDropAt(target)
    },
    onDragLeave: e => {
      if (!e.currentTarget.contains(e.relatedTarget) && dropAt?.startsWith('f:' + fid + ':')) setDropAt(null)
    },
    onDrop: e => {
      const d = drag.current
      const zone = d ? zoneOf(e, d) : null
      drag.current = null
      setDropAt(null)
      if (!d || !canPlace(d, fid, zone)) return
      e.preventDefault()
      e.stopPropagation()
      setTree(t => (d.kind === 'session' ? ops.placeSession(t, d.id, fid) : ops.placeFolder(t, d.id, fid, zone)))
    }
  })
  const folderDropStyle = fid =>
    dropAt === 'f:' + fid + ':into'
      ? dropStyle(true)
      : dropAt === 'f:' + fid + ':before'
        ? { boxShadow: 'inset 0 2px 0 var(--theme-primary)' }
        : dropAt === 'f:' + fid + ':after'
          ? { boxShadow: 'inset 0 -2px 0 var(--theme-primary)' }
          : null

  // ── rows ──
  const sessionRow = (row, depth, keyPrefix = '') => {
    const fid = folderOf(tree, folderIds, row.id)
    // One unpin handler for the menu item and the ⇧-click gesture.
    const unpin = () => {
      if (!canUnpin) {
        host.notify({ kind: 'error', message: 'Update Hermes Desktop, or unpin this chat in Sessions (⋯ → Unpin).' })
        return
      }
      unpinAndReconcile(row, {
        refresh: refreshRows,
        forget: id => {
          dropRow(id)
          setTree(t => ops.forgetSession(t, id))
        },
        notifyError: err => host.notifyError(err, 'Could not unpin that chat')
      }).catch(err => console.error('[pinned-folders] unpin failed', err))
    }
    const items = chatMenuItems(row, {
      fid,
      flat,
      canUnpin,
      act: {
        open: intent => openRow(row, intent),
        copyId: () => copyId(row),
        place: folder => setTree(t => ops.placeSession(t, row.id, folder)),
        unpin,
        del: () => setDeleting(row),
        rename: () => setEditing('s:' + row.id),
        isPinned: (tree.pinned || []).includes(row.id),
        togglePin: () => setTree(t => ops.togglePin(t, row.id)),
        archive: () => archiveRow(row),
        // #full
        toggleRead: () => toggleRead(row)
        // #end
      }
    })
    const active = focused && focused === row.id
    const renaming = editing === 's:' + row.id
    const el = jsxs(
      'div',
      {
        ...dragProps('session', row.id),
        ...dropProps(
          's:' + row.id,
          d => d.kind === 'session' && d.id !== row.id,
          d => setTree(t => ops.placeSession(t, d.id, fid, row.id))
        ),
        className: 'hover:bg-(--ui-control-hover-background)',
        style: rowStyle(depth, {
          ...(active ? { background: 'var(--ui-row-active-background)' } : null),
          ...(dropAt === 's:' + row.id ? { boxShadow: 'inset 0 2px 0 var(--theme-primary)' } : null)
        }),
        title: (row.title || row.preview || row.id) + '\nMaj+clic : épingler / désépingler',
        onClick: e => !renaming && handlePinnedRowClick(e, { open: intent => openRow(row, intent), unpin: () => setTree(t => ops.togglePin(t, row.id)) }),
        onMouseDown: e => { if (e.button === 1) e.preventDefault() },
        onAuxClick: e => {
          if (e.button !== 1 || renaming) return
          e.preventDefault()
          e.stopPropagation()
          openRow(row, 'tab')
        },
        // #full
        onDoubleClick: e => {
          e.stopPropagation()
          setEditing('s:' + row.id)
        },
        // #end
        children: [
          (tree.pinned || []).includes(row.id)
            ? jsx('span', { title: 'Épinglée', className: 'text-(--ui-text-tertiary)', style: { display: 'grid', placeItems: 'center', flexShrink: 0, marginRight: -2 }, children: jsx(Codicon, { name: 'pinned', size: '0.6875rem' }) }, 'pin')
            : null,
          jsx(SidebarRowLead, { children: jsx(SessionStatusDot, { storedSessionId: row.id, session: row }) }, 'dot'),
          renaming
            ? jsx(
                NameInput,
                {
                  initial: row.title || '',
                  onDone: value => {
                    setEditing(null)
                    if (value != null) renameRow(row, value)
                  }
                },
                'edit'
              )
            : jsx(
                'span',
                {
                  style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                  children: row.title || row.preview || 'Untitled'
                },
                'title'
              ),
          jsx(RowMenu, { items }, 'menu')
        ]
      }
    )
    return jsx(WithContextMenu, { items, children: el }, keyPrefix + 's:' + row.id)
  }

  const folderRow = (f, depth) => {
    if (view && !view.folders.has(f.id)) return []
    // While filtering, every surviving folder shows open so matches are visible.
    const open = view ? true : !tree.collapsed[f.id]
    const moveTargets = flat.filter(({ f: o }) => o.id !== f.id && !isDescendant(tree, o.id, f.id))
    const total = countIn(f.id)
    const general = f.generalSession || null
    const generalRow = general ? rowById.get(general) : null
    const openGeneral = intent =>
      host
        .openSession(general, { profile: generalRow?.profile || undefined, ...(intent ? { intent } : {}) })
        .catch(err => host.notifyError(err, 'Impossible d’ouvrir la conversation générale'))
    // Candidates: chats filed directly in this folder, then those beneath it.
    const candidates = canHaveGeneral(f)
      ? [...(filedIn.get(f.id) || []), ...(childFolders.get(f.id) || []).flatMap(c => chatsBeneath(c.id, sessionsIn, childFolders, null))]
          .sort((a, b) => recencyMs(b) - recencyMs(a))
          .slice(0, 15)
      : []
    const generalItems = canHaveGeneral(f)
      ? [
          '-',
          { header: 'Conversation générale' },
          ...(general ? [{ label: 'Ouvrir la conversation générale', icon: 'comment-discussion', onSelect: () => openGeneral() }] : []),
          ...candidates.map(r => ({
            label: (r.id === general ? '' : 'Définir : ') + (r.title || r.preview || 'Sans titre'),
            icon: r.id === general ? 'check' : 'blank',
            indent: 1,
            disabled: r.id === general,
            onSelect: () => setTree(t => ops.setGeneral(t, f.id, r.id))
          })),
          ...(!candidates.length && !general ? [{ label: 'Aucune conversation dans ce dossier', icon: 'blank', disabled: true, onSelect: () => {} }] : []),
          ...(general ? [{ label: 'Retirer la conversation générale', icon: 'close', onSelect: () => setTree(t => ops.setGeneral(t, f.id, null)) }] : [])
        ]
      : []
    const items = [
      { label: 'Open all as tabs' + (total ? ` (${total})` : ''), icon: 'multiple-windows', disabled: !total, onSelect: () => openAllAsTabs(f.id) },
      { label: 'Ouvrir les fichiers', icon: 'folder-opened', onSelect: () => openFiles(folderPathCandidates(tree, f.id), f.name) },
      '-',
      { label: 'New subfolder', icon: 'new-folder', onSelect: () => newFolder(f.id) },
      // #full
      autoFolder === f.id
        ? { label: 'Stop sending new chats here', icon: 'close', onSelect: () => setAutoFolderPersist(null) }
        : { label: 'New chats land here', icon: 'sparkle', onSelect: () => setAutoFolderPersist(f.id) },
      // #end
      { label: 'Rename', icon: 'edit', onSelect: () => setEditing(f.id) },
      '-',
      { header: 'Color' },
      { swatches: true, value: f.color, onChange: c => setTree(t => ops.setColor(t, f.id, c)) },
      '-',
      { header: 'Move into' },
      { label: 'Top level', icon: 'root-folder', disabled: !f.parent, onSelect: () => setTree(t => ops.moveFolder(t, f.id, ROOT)) },
      ...moveTargets.map(({ f: o, depth: d }) => ({
        label: o.name,
        icon: 'folder',
        indent: d,
        disabled: o.id === f.parent,
        onSelect: () => setTree(t => ops.moveFolder(t, f.id, o.id))
      })),
      '-',
      ...generalItems,
      '-',
      { label: 'Delete folder (keeps its chats)', icon: 'trash', destructive: true, onSelect: () => setTree(t => ops.deleteFolder(t, f.id)) }
    ]
    // Activity badge: only on a CLOSED folder — an open one shows its own dots.
    const act = !open ? activity.get(f.id) : null
    const badge = act
      ? jsxs(
          'span',
          {
            title: [act.unread ? `${act.unread} unread` : null, act.active ? 'agent working inside' : null].filter(Boolean).join(' · '),
            style: { display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: '0.6875rem', flexShrink: 0 },
            children: [
              act.active
                ? jsx('span', { style: { width: 6, height: 6, borderRadius: 9999, background: 'var(--ui-accent)' } }, 'a')
                : null,
              act.unread
                ? jsxs('span', {
                    style: { display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--ui-success)' },
                    children: [jsx('span', { style: { width: 6, height: 6, borderRadius: 9999, background: 'var(--ui-success)' } }, 'd'), act.unread]
                  }, 'u')
                : null
            ]
          },
          'act'
        )
      : null
    const header = jsxs(
      'div',
      {
        ...dragProps('folder', f.id),
        ...folderDrop(f.id),
        className: 'hover:bg-(--ui-control-hover-background)',
        style: rowStyle(depth, {
          ...(general && focused === general ? { background: 'var(--ui-row-active-background)' } : null),
          ...folderDropStyle(f.id)
        }),
        onClick: () => editing !== f.id && !view && setTree(t => ops.toggle(t, f.id)),
        onDoubleClick: e => {
          e.stopPropagation()
          setEditing(f.id)
        },
        children: [
          jsx(DisclosureCaret, { open, className: 'text-(--ui-text-tertiary)' }, 'caret'),
          jsx(
            Codicon,
            {
              name: open ? 'folder-opened' : 'folder',
              size: '0.875rem',
              className: f.color ? undefined : 'text-(--ui-text-tertiary)',
              style: f.color ? { color: f.color } : undefined
            },
            'icon'
          ),
          editing === f.id
            ? jsx(
                NameInput,
                {
                  initial: f.name,
                  onDone: value => {
                    setEditing(null)
                    if (value != null) setTree(t => ops.rename(t, f.id, value))
                  }
                },
                'edit'
              )
            : jsx(
                'span',
                {
                  style: {
                    flex: 1,
                    minWidth: 0,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    fontWeight: 500,
                    ...(general ? { cursor: 'pointer' } : null)
                  },
                  // With a general chat, the name opens it (⌘/Ctrl: new tab);
                  // the rest of the row (caret, icon) still folds the folder.
                  ...(general
                    ? {
                        title: 'Ouvrir ' + (generalRow?.title || 'la conversation générale'),
                        onClick: e => {
                          if (editing === f.id) return
                          e.stopPropagation()
                          openGeneral(e.metaKey || e.ctrlKey ? 'tab' : undefined)
                        }
                      }
                    : null),
                  children: f.name
                },
                'name'
              ),
          general
            ? jsx(
                'span',
                {
                  title: 'Conversation générale' + (generalRow?.title ? ' : ' + generalRow.title : '') + (generalRow?.unread ? ' (non lue)' : ''),
                  className: generalRow?.unread ? 'text-(--ui-success)' : 'text-(--ui-text-quaternary)',
                  style: { display: 'grid', placeItems: 'center', flexShrink: 0 },
                  children: jsx(Codicon, { name: 'comment-discussion', size: '0.75rem' })
                },
                'general'
              )
            : null,
          // #full
          autoFolder === f.id
            ? jsx('span', { title: 'New chats land here', className: 'text-(--ui-text-tertiary)', style: { display: 'grid', placeItems: 'center' }, children: jsx(Codicon, { name: 'sparkle', size: '0.75rem' }) }, 'auto')
            : null,
          // #end
          badge,
          jsx('span', { className: 'text-(--ui-text-quaternary)', style: { fontSize: '0.6875rem' }, children: total || '' }, 'n'),
          jsx(RowMenu, { items }, 'menu')
        ]
      }
    )
    const wrapped = jsx(WithContextMenu, { items, children: header }, 'fh:' + f.id)
    if (!open) return [wrapped]
    return [
      wrapped,
      ...(childFolders.get(f.id) || []).flatMap(c => folderRow(c, depth + 1)),
      ...visibleRows(sessionsIn.get(f.id), view).map(r => sessionRow(r, depth + 1))
    ]
  }

  const unsortedAll = sessionsIn.get(ROOT) || []
  const recentCut = Date.now() - RECENT_DAYS * 86400000
  const unsorted = view || showOld ? unsortedAll : unsortedAll.filter(r => recencyMs(r) >= recentCut)
  const olderCount = unsortedAll.length - unsorted.length
  const unsortedShown = visibleRows(unsorted, view)
  const unsortedOpen = view ? true : !tree.collapsed.__unsorted
  const unsortedRows = view && !unsortedShown.length ? [] : [
    jsxs(
      'div',
      {
        ...intoFolder(ROOT),
        className: 'hover:bg-(--ui-control-hover-background)',
        style: rowStyle(0, dropStyle(dropAt === 'f:root')),
        onClick: () => !view && setTree(t => ops.toggle(t, '__unsorted')),
        children: [
          jsx(DisclosureCaret, { open: unsortedOpen, className: 'text-(--ui-text-tertiary)' }, 'caret'),
          jsx(Codicon, { name: 'inbox', size: '0.875rem', className: 'text-(--ui-text-tertiary)' }, 'icon'),
          jsx('span', { style: { flex: 1, fontWeight: 500 }, className: 'text-(--ui-text-secondary)', children: 'À classer' }, 'name'),
          jsx('span', { className: 'text-(--ui-text-quaternary)', style: { fontSize: '0.6875rem', paddingRight: 24 }, children: unsorted.length || '' }, 'n')
        ]
      },
      'unsorted'
    ),
    ...(unsortedOpen ? unsortedShown.map(r => sessionRow(r, 1)) : []),
    ...(unsortedOpen && !view && (olderCount > 0 || showOld)
      ? [jsx('div', {
          className: 'hover:bg-(--ui-control-hover-background) text-(--ui-text-tertiary)',
          style: rowStyle(1, { fontSize: '0.75rem', cursor: 'pointer' }),
          onClick: () => setShowOld(v => !v),
          children: showOld ? 'Voir seulement les ' + RECENT_DAYS + ' derniers jours' : 'Voir plus (' + olderCount + ' plus anciennes)'
        }, 'older')]
      : [])
  ]

  const note = text =>
    jsx('div', { className: 'text-(--ui-text-tertiary)', style: { padding: '8px 10px', fontSize: '0.75rem' }, children: text }, 'note')

  let body
  if (rows == null && !error) {
    body = [note('Loading pinned chats…')]
  } else if (rows == null) {
    body = [note('Could not load pinned chats: ' + error)]
  } else {
    body = [...(childFolders.get(ROOT) || []).flatMap(f => folderRow(f, 0)), ...unsortedRows]
    if (rows.length === 0) body.push(note('Aucune conversation pour l’instant.'))
    else if (view && !body.length) body.push(note(query.trim() ? 'Nothing matches “' + query.trim() + '”.' : 'No pinned chats match this view.'))
  }

  const pick = (label, on, onSelect) => ({ label, icon: on ? 'check' : 'blank', onSelect })
  const filterItems = [
    { header: 'Order' },
    pick('Manual', viewOpts.order === 'manual', () => setView({ order: 'manual' })),
    pick('Most recent', viewOpts.order === 'recent', () => setView({ order: 'recent' })),
    '-',
    pick('Épinglées seulement', viewOpts.pinnedOnly, () => setView({ pinnedOnly: !viewOpts.pinnedOnly })),
    pick('Unread only', viewOpts.unreadOnly, () => setView({ unreadOnly: !viewOpts.unreadOnly })),
    { header: 'Status' },
    pick('All', viewOpts.status === 'all', () => setView({ status: 'all' })),
    pick('Unread', viewOpts.status === 'unread', () => setView({ status: 'unread' })),
    pick('Working', viewOpts.status === 'working', () => setView({ status: 'working' })),
    { header: 'Profile' },
    pick('All profiles', viewOpts.profile === 'all', () => setView({ profile: 'all' })),
    pick('Current profile' + (currentProfile ? ` (${currentProfile})` : ''), viewOpts.profile === 'current', () => setView({ profile: 'current' })),
    '-',
    collapseAllItem({ filtering: !!view, empty: !tree.folders.length && !unsorted.length, collapse: () => setTree(ops.collapseAll) }),
    { label: 'Reset view', icon: 'discard', disabled: viewIsDefault(viewOpts), onSelect: () => setTree(ops.resetView) }
  ]
  const narrowed = viewFilters(viewOpts)

  return jsxs('div', {
    'data-pinned-folders': '',
    style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
    children: [
      jsx(NavList, {}, 'nav'),
      jsxs(
        'div',
        {
          style: { display: 'flex', alignItems: 'center', gap: 2, padding: '6px 6px 4px 10px', flexShrink: 0 },
          children: [
            jsx(
              'span',
              {
                style: { flex: 1, fontSize: '0.64rem', fontWeight: 600, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'var(--theme-primary)' },
                children: 'Dossiers'
              },
              'label'
            ),
            // #full
            jsx(IconButton, { icon: autoPin ? 'pinned' : 'pin', title: autoPin ? 'Auto-pin chats I start: ON' : 'Auto-pin chats I start: OFF', onClick: () => { const next = !autoPin; setAutoPin(next); store.set('autoPin', next) } }, 'auto'),
            jsx(IconButton, { icon: hideCore ? 'eye-closed' : 'eye', title: hideCore ? 'Show core Pinned list in Sessions' : 'Hide core Pinned list in Sessions', onClick: toggleHideCore }, 'hide'),
            // #end
            jsx(IconButton, { icon: viewOpts.pinnedOnly ? 'pinned' : 'pin', title: viewOpts.pinnedOnly ? 'Tout afficher' : 'Seulement les conversations épinglées (sujets en cours)', onClick: () => setView({ pinnedOnly: !viewOpts.pinnedOnly }) }, 'pinonly'),
            onSwitch ? jsx(IconButton, { icon: 'list-flat', title: 'Vue Sujets', onClick: () => onSwitch('sujets') }, 'sujets') : null,
            jsx(IconButton, { icon: 'new-folder', title: 'New folder', onClick: () => newFolder(ROOT) }, 'new'),
            jsx(RowMenu, { items: filterItems, icon: narrowed ? 'filter-filled' : 'filter', label: narrowed ? 'Filter and order (filtered)' : 'Filter and order' }, 'filter'),
            jsx(RowMenu, { items: layoutItems, icon: 'kebab-vertical', label: 'More' }, 'more')
          ]
        },
        'head'
      ),
      rows && rows.length
        ? jsx(
            'div',
            {
              style: { padding: '0 10px 4px', flexShrink: 0, display: 'flex' },
              children: jsx(SearchField, {
                placeholder: 'Filter folders and chats',
                value: query,
                onChange: setQuery,
                containerClassName: 'w-full'
              })
            },
            'filter'
          )
        : null,
      jsx(
        WithContextMenu,
        {
          items: layoutItems,
          children: jsx('div', {
            style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 6px 8px' },
            children: [...body, error && rows ? jsx('div', { className: 'text-(--ui-text-quaternary)', style: { padding: '6px 10px', fontSize: '0.6875rem' }, children: 'Refresh failed; showing last list.' }, 'stale') : null]
          })
        },
        'list'
      ),
      rows && rows.length && canUnpin
        ? jsx('div', { className: 'text-(--ui-text-quaternary)', style: { padding: '4px 10px 6px', fontSize: '0.6875rem', flexShrink: 0 }, children: 'Shift-click a chat to unpin' }, 'hint')
        : null,
      jsx(ImportDialog, { open: importing, onOpenChange: setImporting, onImport: next => mutateTree(key, t => ({ ...next, view: t.view })) }, 'import'),
      jsx(
        ConfirmDialog,
        {
          open: deleting != null,
          onClose: () => setDeleting(null),
          onConfirm: () => deleteRow(deleting),
          title: 'Delete this chat?',
          description: `"${deleting?.title || deleting?.preview || 'Untitled'}" and its whole transcript are deleted for good. This can't be undone.`,
          confirmLabel: 'Delete',
          destructive: true
        },
        'delete'
      )
    ]
  })
}

// ── Grille (v0.8.0) ──────────────────────────────────────────────────────────
// A main-area tab (host.openWorkspace): companies in columns, statuses in rows,
// one card per chat. Click opens, right-click sets status / wait / archive,
// dragging a card to another row changes its status. Clicking a company header
// closes the grid and shows that company in the sidebar, grouped by status.

const GRID_ID = 'pinned-folders:grid'
const SIDEBAR_PANE_ID = 'pinned-folders:pane'
let gridClose = null

export function openGrid() {
  if (typeof host.openWorkspace !== 'function') return host.notifyError(new Error('openWorkspace unavailable'), 'Cette version de Hermes ne sait pas ouvrir la grille')
  try {
    gridClose = host.openWorkspace(GRID_ID, {
      title: 'Grille',
      minWidth: '36rem',
      render: () => jsx(GridPane, {}),
      onClose: () => { gridClose = null }
    })
  } catch (err) {
    host.notifyError(err, 'Impossible d’ouvrir la grille')
  }
}

function closeGrid() {
  const close = gridClose
  gridClose = null
  try { close?.() } catch (err) { console.error('[pinned-folders] close grid', err) }
}

// Fold a company out of the grid: the sidebar shows it alone, grouped by status.
function foldToSidebar(orgId) {
  const before = store.get('subjectsOrgs', [])
  if (store.get('subjectsGroup', 'date') !== 'status') store.set('subjectsOrgsBefore', before)
  store.set('subjectsOrgs', [orgId])
  store.set('subjectsGroup', 'status')
  store.set('mode', 'sujets')
  emit({ type: 'subjects-focus', orgs: [orgId], group: 'status' })
  try { host.revealPane?.(SIDEBAR_PANE_ID) } catch {}
  setTimeout(closeGrid, 0)
}

const GRID_CSS = `
[data-pf-grid]{height:100%;width:100%;min-width:0;contain:inline-size;min-height:0;display:flex;flex-direction:column;background:var(--ui-chat-surface-background, var(--background));color:var(--foreground, inherit)}
[data-pf-grid] .pfg-head{display:flex;align-items:baseline;gap:12px;padding:16px 20px 12px;flex-shrink:0}
[data-pf-grid] .pfg-title{font-size:1rem;font-weight:600;letter-spacing:-.01em}
[data-pf-grid] .pfg-meta{font-size:0.75rem;color:var(--ui-text-tertiary)}
[data-pf-grid] .pfg-hint{margin-left:auto;font-size:0.6875rem;color:var(--ui-text-quaternary, var(--ui-text-tertiary))}
[data-pf-grid] .pfg-scroll{flex:1;min-height:0;min-width:0;overflow:auto;padding:0 20px 20px}
[data-pf-grid] .pfg-grid{display:grid;gap:8px;align-items:stretch}
[data-pf-grid] .pfg-colh{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:8px;height:36px;padding:0 10px;border-radius:8px;cursor:pointer;user-select:none;font-size:0.8125rem;font-weight:600;background:linear-gradient(var(--ui-chat-surface-background, transparent), var(--ui-chat-surface-background, transparent)), var(--ui-base, var(--background, #0b0d12));box-shadow:inset 0 3px 0 var(--c), 0 6px 8px -6px rgba(0,0,0,.5)}
[data-pf-grid] .pfg-colh:hover{color:var(--theme-primary)}
[data-pf-grid] .pfg-colh .pfg-n{margin-left:auto;font-weight:500;font-size:0.6875rem;color:var(--ui-text-tertiary)}
[data-pf-grid] .pfg-colh.pfg-band{justify-content:center;padding:0;font-size:0.625rem;color:var(--ui-text-tertiary)}
[data-pf-grid] .pfg-corner{position:sticky;top:0;z-index:3;background:linear-gradient(var(--ui-chat-surface-background, transparent), var(--ui-chat-surface-background, transparent)), var(--ui-base, var(--background, #0b0d12))}
[data-pf-grid] .pfg-rowh{display:flex;flex-direction:column;gap:2px;padding:10px 2px 0;font-size:0.6875rem;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--ui-text-tertiary);user-select:none}
[data-pf-grid] .pfg-rowh .pfg-n{font-weight:500;letter-spacing:0;text-transform:none;color:var(--ui-text-quaternary, var(--ui-text-tertiary))}
[data-pf-grid] .pfg-rowh.pfg-fold{cursor:pointer}
[data-pf-grid] .pfg-rowh.pfg-fold:hover{color:var(--foreground, inherit)}
[data-pf-grid] .pfg-cell{display:flex;flex-direction:column;gap:6px;padding:6px;border-radius:10px;background:var(--ui-bg-tertiary, rgba(127,127,127,.07));min-height:76px;box-sizing:border-box}
[data-pf-grid] .pfg-cell.pfg-band{background:repeating-linear-gradient(135deg, transparent 0 6px, rgba(127,127,127,.06) 6px 12px)}
[data-pf-grid] .pfg-cell.pfg-over{box-shadow:inset 0 0 0 2px var(--theme-primary);background:color-mix(in srgb, var(--theme-primary) 10%, transparent)}
[data-pf-grid] .pfg-cell.pfg-thin{min-height:34px;justify-content:center;align-items:center;font-size:0.6875rem;color:var(--ui-text-quaternary, var(--ui-text-tertiary));cursor:pointer}
[data-pf-grid] .pfg-card{position:relative;box-sizing:border-box;height:var(--pfg-h, auto);flex-shrink:0;padding:8px 9px 8px 12px;border-radius:7px;background:var(--ui-bg-elevated, var(--background));border:1px solid var(--ui-stroke-tertiary);box-shadow:inset 3px 0 0 var(--c);font-size:0.78125rem;line-height:1.32;cursor:pointer;user-select:none;overflow:hidden;overflow-wrap:break-word;hyphens:auto}
[data-pf-grid] .pfg-card:hover{border-color:var(--ui-stroke-secondary);background:var(--ui-row-hover-background, var(--ui-control-hover-background))}
[data-pf-grid] .pfg-card.pfg-closed{opacity:.62}
[data-pf-grid] .pfg-card.pfg-dragging{opacity:.35}
[data-pf-grid] .pfg-card.pfg-hasw{overflow:visible}
[data-pf-grid] .pfg-wait{float:right;position:relative;display:inline-flex;align-items:center;gap:3px;height:19px;margin:-2px -3px 2px 6px;padding:0 7px 0 5px;border-radius:10px;background:var(--theme-primary);color:var(--primary-foreground, #fff);font-size:0.6875rem;font-weight:700;line-height:19px;white-space:nowrap}
[data-pf-grid] .pfg-wait.pfg-late{background:var(--ui-red, #E5484D);color:#fff}
[data-pf-grid] .pfg-tip{display:none;position:absolute;right:0;top:calc(100% + 6px);z-index:30;white-space:nowrap;padding:6px 10px;border-radius:7px;background:var(--ui-bg-elevated, var(--background));border:1px solid var(--ui-stroke-secondary);box-shadow:0 8px 24px rgba(0,0,0,.28);color:var(--foreground, inherit);font-weight:500;font-size:0.75rem;line-height:1.4}
[data-pf-grid] .pfg-wait:hover .pfg-tip{display:block}
[data-pf-grid] .pfg-in{display:flow-root}
`

// Card height: one value for the whole grid, measured from the tallest title
// at the current column width (cards never clip text), at least two lines.
const CARD_PAD = 18 // 8 + 8 padding + 2 border
const CARD_MIN_LINES = 2

function WaitDialog({ card, onClose, onSubmit }) {
  const [who, setWho] = useState('')
  const [due, setDue] = useState('')
  useEffect(() => {
    if (card) {
      setWho(card.wait?.who || '')
      setDue(card.wait?.due || '')
    }
  }, [card])
  const submit = () => {
    if (who.trim()) onSubmit(who.trim(), due || undefined)
  }
  const keys = e => {
    e.stopPropagation()
    if (e.key === 'Enter') submit()
  }
  return jsx(Dialog, {
    open: !!card,
    onOpenChange: o => !o && onClose(),
    children: jsxs(DialogContent, {
      children: [
        jsxs(DialogHeader, { children: [jsx(DialogTitle, { children: 'En attente' }, 't'), jsx(DialogDescription, { children: card ? card.title : '' }, 'd')] }, 'h'),
        jsxs('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: '0.75rem' }, children: [jsx('span', { children: 'Chez qui (prénom ou initiales)' }, 'l'), jsx(Input, { value: who, autoFocus: true, placeholder: 'David', onChange: e => setWho(e.target.value), onKeyDown: keys }, 'i')] }, 'w'),
        jsxs('label', { style: { display: 'flex', flexDirection: 'column', gap: 4, fontSize: '0.75rem' }, children: [jsx('span', { children: 'Pour quand (facultatif)' }, 'l'), jsx(Input, { type: 'date', value: due, onChange: e => setDue(e.target.value), onKeyDown: keys }, 'i')] }, 'd'),
        jsxs(DialogFooter, {
          children: [
            jsx(Button, { variant: 'ghost', onClick: onClose, children: 'Annuler' }, 'c'),
            jsx(Button, { disabled: !who.trim(), onClick: submit, children: 'Enregistrer' }, 'ok')
          ]
        }, 'f')
      ]
    })
  })
}

function GridPane() {
  const connectionId = useValue(host.state.connectionId)
  const key = treeKey(connectionId)
  const [tree, setTreeRaw] = useState(() => loadTree(key))
  useEffect(() => {
    setTreeRaw(loadTree(key))
    return onBus(ev => ev.type === 'tree' && ev.key === key && setTreeRaw(ev.tree))
  }, [key])
  const setTree = fn => mutateTree(key, fn)
  useServerSync(key)
  const { rows, error, dropRow, refresh: refreshRows } = usePinnedRows(key)
  useEffect(() => onBus(ev => ev.type === 'rows' && refreshRows()), [key])
  const [showClosed, setShowClosedRaw] = useState(() => store.get('gridClosedOpen', false) === true)
  const setShowClosed = v => { setShowClosedRaw(v); store.set('gridClosedOpen', v) }
  const [waitCard, setWaitCard] = useState(null)
  const [drag, setDrag] = useState(null) // { card, over }
  const scrollRef = useRef(null)
  const titleEls = useRef(new Map())
  const [cardH, setCardH] = useState(0)
  const [width, setWidth] = useState(0)
  const now = Date.now()

  const legacyTitles = store.get(CLOSED_TITLES_KEY, {})
  const cols = useMemo(() => gridModel(tree, rows || [], legacyTitles), [tree, rows])
  const open = cols.reduce((n, c) => n + c.cells.cours.length + c.cells.veille.length, 0)
  const waiting = cols.reduce((n, c) => n + [...c.cells.cours, ...c.cells.veille].filter(x => x.wait).length, 0)
  const closedN = cols.reduce((n, c) => n + c.cells.clos.length, 0)

  const setArchived = (id, profile, archived) => rest('/archive', { method: 'POST', body: { session_id: id, archived, ...(profile ? { profile } : {}) } })
  const profileOf = card => (card.row && card.row.profile) || card.profile || null

  const setStatus = (card, status) => {
    if (status === card.status) return
    if (!rest && (status === 'clos' || card.closed)) return host.notifyError(new Error('No backend connection'), 'Impossible de changer le statut')
    if (status === 'clos') {
      dropRow(card.id)
      setTree(t => ops.closeSession(t, card.id, card.title))
      setArchived(card.id, profileOf(card), true).catch(err => {
        host.notifyError(err, 'Impossible de clore')
        setTree(t => ops.reopenSession(t, card.id, card.status))
        refreshRows()
      })
      return
    }
    if (card.closed) {
      setTree(t => ops.reopenSession(t, card.id, status))
      setArchived(card.id, profileOf(card), false)
        .then(() => refreshRows())
        .catch(err => {
          host.notifyError(err, 'Impossible de rouvrir')
          setTree(t => ops.closeSession(t, card.id, card.title))
        })
      return
    }
    setTree(t => ops.setStatus(t, card.id, status))
  }

  const archive = card => {
    if (card.closed) return setTree(t => ops.forgetSession(t, card.id))
    if (!rest) return host.notifyError(new Error('No backend connection'), 'Impossible d’archiver')
    dropRow(card.id)
    setTree(t => ops.forgetSession(t, card.id))
    setArchived(card.id, profileOf(card), true)
      .then(() => host.notify({ kind: 'success', message: '« ' + card.title + ' » archivée', durationMs: 2500 }))
      .catch(err => {
        host.notifyError(err, 'Impossible d’archiver')
        refreshRows()
      })
  }

  const openCard = (card, intent) =>
    host
      .openSession(card.id, { profile: profileOf(card) || undefined, ...(intent ? { intent } : {}) })
      .catch(err => host.notifyError(err, 'Impossible d’ouvrir cette conversation'))

  const menuFor = card => [
    { header: 'Statut' },
    ...GRID_ROWS.map(r => ({ label: r.label, icon: card.status === r.key ? 'check' : 'blank', disabled: card.status === r.key, onSelect: () => setStatus(card, r.key) })),
    '-',
    card.closed ? null : { label: card.wait ? 'Modifier l’attente…' : 'Mettre en attente…', icon: 'debug-pause', onSelect: () => setWaitCard(card) },
    card.wait ? { label: 'Retirer l’attente', icon: 'debug-continue', onSelect: () => setTree(t => ops.clearWait(t, card.id)) } : null,
    card.closed ? null : '-',
    { label: 'Archiver', icon: 'archive', destructive: true, onSelect: () => archive(card) }
  ]

  // Native drag-and-drop (same mechanism as the Dossiers view): a card dropped
  // on another row of its own column changes status.
  const dropTarget = (row, colId) => (drag && drag.card.colId === colId && row !== drag.card.status ? row : null)
  const cellDnd = (row, colId) => ({
    onDragOver: e => {
      if (!drag || dropTarget(row, colId) == null) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      if (drag.over !== row) setDrag(d => (d ? { ...d, over: row } : d))
    },
    onDragLeave: () => drag && drag.over === row && setDrag(d => (d ? { ...d, over: null } : d)),
    onDrop: e => {
      e.preventDefault()
      const card = drag && drag.card
      setDrag(null)
      if (card && dropTarget(row, colId) != null) setStatus(card, row)
    }
  })

  const pill = card =>
    card.wait
      ? jsxs('span', {
          className: 'pfg-wait' + (waitLate(card.wait, now) ? ' pfg-late' : ''),
          'data-pfg-wait': card.id,
          children: [
            jsx(Codicon, { name: 'debug-pause', size: '0.6875rem' }, 'i'),
            jsx('span', { children: waitShort(card.wait.who) }, 'w'),
            jsx('span', { className: 'pfg-tip', children: waitDetail(card.wait, now) }, 'tip')
          ]
        }, 'pill')
      : null

  const cardEl = (card, color) => {
    const el = jsxs('div', {
      className: 'pfg-card' + (card.closed ? ' pfg-closed' : '') + (card.wait ? ' pfg-hasw' : '') + (drag && drag.card.id === card.id ? ' pfg-dragging' : ''),
      'data-pfg-card': card.id,
      style: { '--c': color },
      draggable: true,
      onDragStart: e => {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', card.id)
        setDrag({ card, over: null })
      },
      onDragEnd: () => setDrag(null),
      onClick: e => openCard(card, e.ctrlKey || e.metaKey ? 'tab' : undefined),
      onAuxClick: e => {
        if (e.button !== 1) return
        e.preventDefault()
        openCard(card, 'tab')
      },
      children: jsxs('div', {
        className: 'pfg-in',
        ref: el => (el ? titleEls.current.set(card.id, el) : titleEls.current.delete(card.id)),
        children: [pill(card), jsx('span', { children: card.title }, 't')]
      })
    })
    return jsx(WithContextMenu, { items: menuFor(card), children: el }, 'c:' + card.id)
  }

  // Measure every title block, keep the tallest; re-measure when the pane width
  // or the cards change.
  useLayoutEffect(() => {
    let max = 0
    let line = 16
    for (const el of titleEls.current.values()) {
      if (!el) continue
      max = Math.max(max, el.offsetHeight)
      const lh = parseFloat(getComputedStyle(el).lineHeight)
      if (lh) line = lh
    }
    const h = Math.ceil(Math.max(max, CARD_MIN_LINES * line)) + CARD_PAD
    if (max && h !== cardH) setCardH(h)
  })
  useEffect(() => {
    const el = scrollRef.current
    if (!el || typeof ResizeObserver !== 'function') return
    const ro = new ResizeObserver(entries => {
      const w = Math.round(entries[0]?.contentRect?.width || 0)
      setWidth(prev => (prev === w ? prev : w))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [rows == null])
  void width // a width change re-renders, the layout effect re-measures

  const colTemplate = '92px ' + cols.map(c => (c.empty ? '38px' : 'minmax(156px, 1fr)')).join(' ')
  const cellClass = (c, row) => 'pfg-cell' + (c.empty ? ' pfg-band' : '') + (drag && drag.card.colId === c.id && drag.over === row && drag.over !== drag.card.status ? ' pfg-over' : '')
  const children = [jsx('div', { className: 'pfg-corner' }, 'corner')]
  for (const c of cols) {
    const n = c.cells.cours.length + c.cells.veille.length
    children.push(
      jsxs('div', {
        className: 'pfg-colh' + (c.empty ? ' pfg-band' : ''),
        style: { '--c': c.color || 'var(--ui-stroke-secondary)' },
        title: c.org ? c.name + ' · ' + n + ' ouverte' + (n > 1 ? 's' : '') + '\nClic : replier dans la barre latérale' : c.name,
        onClick: () => c.org && foldToSidebar(c.id),
        children: c.empty ? [orgShort(c.name)] : [jsx('span', { children: c.org ? orgLabel(c.name) : c.name }, 'n'), jsx('span', { className: 'pfg-n', children: n }, 'c')]
      }, 'h:' + c.id)
    )
  }
  for (const r of GRID_ROWS) {
    const count = cols.reduce((n, c) => n + c.cells[r.key].length, 0)
    const folded = r.key === 'clos' && !showClosed
    children.push(
      jsxs('div', {
        className: 'pfg-rowh' + (r.key === 'clos' ? ' pfg-fold' : ''),
        onClick: r.key === 'clos' ? () => setShowClosed(!showClosed) : undefined,
        children: [jsx('span', { children: r.label + (r.key === 'clos' ? (showClosed ? ' ▾' : ' ▸') : '') }, 'l'), jsx('span', { className: 'pfg-n', children: count }, 'n')]
      }, 'r:' + r.key)
    )
    for (const c of cols) {
      const cards = c.cells[r.key]
      const color = c.color || 'var(--ui-stroke-secondary)'
      children.push(
        jsx('div', {
          className: cellClass(c, r.key) + (folded ? ' pfg-thin' : ''),
          'data-pfg-row': r.key,
          'data-pfg-col': c.id,
          title: c.empty && !folded ? c.name + ' : aucune conversation ouverte' : undefined,
          onClick: folded ? () => setShowClosed(true) : undefined,
          ...cellDnd(r.key, c.id),
          children: folded ? (cards.length ? String(cards.length) : '') : cards.map(card => cardEl(card, color))
        }, 'x:' + r.key + ':' + c.id)
      )
    }
  }

  let content
  if (rows == null && !error) content = jsx('div', { className: 'pfg-meta', style: { padding: 20 }, children: 'Chargement…' })
  else if (rows == null) content = jsx('div', { className: 'pfg-meta', style: { padding: 20 }, children: 'Impossible de charger les conversations : ' + error })
  else content = jsx('div', { className: 'pfg-grid', style: { gridTemplateColumns: colTemplate, ...(cardH ? { '--pfg-h': cardH + 'px' } : {}) }, children })

  return jsxs('div', {
    'data-pinned-folders': '',
    'data-pf-grid': '',
    children: [
      jsx('style', { children: GRID_CSS }, 'css'),
      jsxs('div', {
        className: 'pfg-head',
        children: [
          jsx('span', { className: 'pfg-title', children: 'Conversations' }, 't'),
          jsx('span', { className: 'pfg-meta', children: open + ' ouvertes · ' + waiting + ' en attente · ' + closedN + ' closes' }, 'm'),
          jsx('span', { className: 'pfg-hint', children: 'Clic droit : statut, attente · Glisser vers une autre ligne : changer le statut · Clic sur une société : la replier' }, 'h')
        ]
      }, 'head'),
      jsx('div', { className: 'pfg-scroll', ref: scrollRef, children: content }, 'scroll'),
      jsx(WaitDialog, {
        card: waitCard,
        onClose: () => setWaitCard(null),
        onSubmit: (who, due) => {
          const id = waitCard.id
          setWaitCard(null)
          setTree(t => ops.setWait(t, id, who, due))
        }
      }, 'wait')
    ]
  })
}

// ── Sujets view (v0.7.0) ─────────────────────────────────────────────────────
// The default view of the tab: every chat in one list sorted by last activity,
// grouped by date, with the company buttons as filter (v0.7.1) and hover actions.
// The folder view stays one click away (filet de sécurité).

const SUBJECTS_CSS = `
[data-pf-subjects] .pfs-row{display:grid;grid-template-columns:8px minmax(0,1fr) auto;gap:9px;align-items:center;padding:5px 8px;border-radius:7px;cursor:pointer;position:relative;user-select:none}
[data-pf-subjects] .pfs-row:hover{background:var(--ui-row-hover-background, var(--ui-control-hover-background))}
[data-pf-subjects] .pfs-row.pfs-sel{background:var(--ui-row-active-background)}
[data-pf-subjects] .pfs-dot{width:8px;height:8px;border-radius:50%}
[data-pf-subjects] .pfs-tt{display:flex;align-items:baseline;min-width:0;font-size:0.8125rem;line-height:1.35}
[data-pf-subjects] .pfs-tx{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
[data-pf-subjects] .pfs-sub{font-size:0.6875rem;color:var(--ui-text-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.3}
[data-pf-subjects] .pfs-tm{font-size:0.6875rem;color:var(--ui-text-tertiary);white-space:nowrap}
[data-pf-subjects] .pfs-row.pfs-fresh .pfs-tm{color:var(--ui-text-secondary, inherit)}
[data-pf-subjects] .pfs-right{position:relative;min-width:44px;display:flex;justify-content:flex-end}
[data-pf-subjects] .pfs-hv{display:none;gap:2px;position:absolute;right:-2px;top:50%;transform:translateY(-50%)}
[data-pf-subjects] .pfs-row:hover .pfs-hv{display:flex}
[data-pf-subjects] .pfs-row:hover .pfs-tm{visibility:hidden}
[data-pf-subjects] .pfs-ib{width:22px;height:22px;border-radius:5px;display:grid;place-items:center;color:var(--ui-text-tertiary);background:transparent;border:0;cursor:pointer}
[data-pf-subjects] .pfs-ib:hover{background:var(--ui-control-active-background, var(--ui-control-hover-background));color:var(--foreground, inherit)}
[data-pf-subjects] .pfs-tri{font-size:0.625rem;color:var(--ui-orange, #D08A34);margin-left:6px;white-space:nowrap;flex-shrink:0}
[data-pf-subjects] .pfs-grp{display:flex;justify-content:space-between;padding:10px 8px 3px;font-size:0.6875rem;font-weight:600;color:var(--ui-text-quaternary, var(--ui-text-tertiary));letter-spacing:.03em;cursor:pointer;user-select:none;text-transform:uppercase}
[data-pf-subjects] .pfs-more{padding:3px 8px 3px 25px;font-size:0.71875rem;color:var(--ui-text-tertiary);cursor:pointer}
[data-pf-subjects] .pfs-more:hover{color:var(--foreground, inherit)}
[data-pf-subjects] .pfs-gens{display:grid;grid-template-columns:repeat(auto-fill,minmax(38px,1fr));gap:4px}
[data-pf-subjects] .pfs-gen{height:28px;border-radius:7px;border:1px solid var(--ui-stroke-tertiary);background:var(--ui-bg-card, transparent);display:flex;align-items:center;justify-content:center;font-size:0.6875rem;font-weight:600;cursor:pointer;position:relative}
[data-pf-subjects] .pfs-gen:hover{background:var(--ui-control-hover-background)}
[data-pf-subjects] .pfs-gen.pfs-on{background:var(--ui-control-active-background, var(--ui-control-hover-background));border-color:currentColor;box-shadow:inset 0 0 0 1px currentColor}
[data-pf-subjects] .pfs-gen.pfs-off{opacity:.4}
[data-pf-subjects] .pfs-gico{display:inline-flex;margin-right:5px;color:var(--ui-text-tertiary);flex-shrink:0;align-self:center}
[data-pf-subjects] .pfs-gen .pfs-nu{position:absolute;top:3px;right:4px;width:6px;height:6px;border-radius:50%;background:var(--ui-accent, var(--theme-primary))}
[data-pf-subjects] .pfs-new{border-radius:7px;padding:0 10px;height:28px;font-weight:600;font-size:0.75rem;white-space:nowrap;cursor:pointer;border:0;background:var(--theme-primary);color:var(--primary-foreground, #fff)}
[data-pf-subjects] .pfs-new:hover{filter:brightness(1.08)}
[data-pf-subjects] .pfs-foot{border-top:1px solid var(--ui-stroke-tertiary);padding:6px 12px;font-size:0.71875rem;color:var(--ui-text-tertiary);display:flex;justify-content:space-between;flex-shrink:0}
[data-pf-subjects] .pfs-closed{border-top:1px solid var(--ui-stroke-tertiary);max-height:40%;overflow:auto;padding:4px 6px;flex-shrink:0}
[data-pf-subjects] .pfs-crow{display:flex;align-items:center;gap:8px;padding:4px 8px;border-radius:6px;font-size:0.75rem;color:var(--ui-text-tertiary)}
[data-pf-subjects] .pfs-crow:hover{background:var(--ui-control-hover-background)}
[data-pf-subjects] .pfs-reopen{border:1px solid var(--ui-stroke-tertiary);border-radius:6px;padding:1px 8px;font-size:0.6875rem;cursor:pointer;background:transparent;color:inherit}
[data-pf-subjects] .pfs-wait{display:inline-flex;align-items:center;gap:2px;height:16px;padding:0 6px 0 4px;margin-left:6px;border-radius:8px;background:var(--theme-primary);color:var(--primary-foreground, #fff);font-size:0.625rem;font-weight:700;white-space:nowrap;flex-shrink:0;align-self:center}
[data-pf-subjects] .pfs-wait.pfs-late{background:var(--ui-red, #E5484D);color:#fff}
[data-pf-subjects] .pfs-back{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border-radius:6px;border:1px solid var(--ui-stroke-tertiary);background:transparent;color:inherit;font-size:0.6875rem;font-weight:600;cursor:pointer}
[data-pf-subjects] .pfs-back:hover{background:var(--ui-control-hover-background)}
[data-pf-subjects] .pfs-reopen:hover{background:var(--ui-control-active-background, var(--ui-control-hover-background));color:var(--foreground, inherit)}
`

const CLOSED_TITLES_KEY = 'closedTitles'

function SubjectsPane({ onSwitch }) {
  const connectionId = useValue(host.state.connectionId)
  const focused = useValue(host.state.focusedStoredSessionId)
  const key = treeKey(connectionId)
  const [tree, setTreeRaw] = useState(() => loadTree(key))
  useEffect(() => {
    setTreeRaw(loadTree(key))
    return onBus(ev => ev.type === 'tree' && ev.key === key && setTreeRaw(ev.tree))
  }, [key])
  const setTree = fn => mutateTree(key, fn)
  useServerSync(key)
  const { rows, error, dropRow, patchRow, refresh: refreshRows } = usePinnedRows(key)
  useEffect(() => onBus(ev => ev.type === 'rows' && refreshRows()), [key])

  const [query, setQuery] = useState('')
  const [orgSel, setOrgSel] = useState(() => store.get('subjectsOrgs', []))
  const [groupBy, setGroupByRaw] = useState(() => (store.get('subjectsGroup', 'date') === 'status' ? 'status' : 'date'))
  const setGroupBy = g => {
    setGroupByRaw(g)
    store.set('subjectsGroup', g)
  }
  // A company folded out of the grid: show it alone, grouped by status.
  useEffect(() => onBus(ev => {
    if (ev.type !== 'subjects-focus') return
    setOrgSel(ev.orgs)
    setGroupByRaw(ev.group)
  }), [])
  const [openGroups, setOpenGroups] = useState({})
  const [showClosed, setShowClosed] = useState(false)
  const [editing, setEditing] = useState(null)
  const [closedTitles, setClosedTitles] = useState(() => store.get(CLOSED_TITLES_KEY, {}))
  const now = Date.now()

  const roots = useMemo(() => tree.folders.filter(f => !f.parent || !tree.folders.some(o => o.id === f.parent)), [tree.folders])
  const rootIds = useMemo(() => new Set(roots.map(f => f.id)), [roots])
  // Forget a company filter whose folder no longer exists.
  const orgs = useMemo(() => new Set(orgSel.filter(id => rootIds.has(id))), [orgSel, rootIds])
  const setOrgs = next => {
    setOrgSel(next)
    store.set('subjectsOrgs', next)
  }

  const all = useMemo(() => subjectRows(tree, rows), [tree, rows])
  const counts = useMemo(() => orgCounts(all), [all])
  const visible = useMemo(() => filterSubjects(all, { orgs, query }), [all, orgs, query])
  const groups = useMemo(() => (groupBy === 'status' ? groupByStatus(tree, visible) : groupSubjects(visible, now)), [visible, groupBy, tree, Math.floor(now / 60000)])
  const backToGrid = () => {
    setGroupBy('date')
    setOrgs(store.get('subjectsOrgsBefore', []))
    openGrid()
  }
  const rowById = useMemo(() => new Map((rows || []).map(r => [r.id, r])), [rows])
  const liveIds = useMemo(() => new Set((rows || []).map(r => r.id)), [rows])
  const closed = closedList(tree, liveIds)
  const single = orgs.size === 1

  const flat = useMemo(() => {
    const out = []
    const kids = new Map()
    for (const f of tree.folders) {
      const p = f.parent && tree.folders.some(o => o.id === f.parent) ? f.parent : ROOT
      if (!kids.has(p)) kids.set(p, [])
      kids.get(p).push(f)
    }
    const walk = (parent, depth) => {
      for (const f of kids.get(parent) || []) {
        out.push({ f, depth })
        walk(f.id, depth + 1)
      }
    }
    walk(ROOT, 0)
    return out
  }, [tree.folders])

  const openRow = (row, intent) =>
    host
      .openSession(row.id, { profile: row.profile || undefined, ...(intent ? { intent } : {}) })
      .catch(err => host.notifyError(err, 'Impossible d’ouvrir cette conversation'))

  const renameRow = (row, title) => {
    const next = String(title || '').trim()
    if (!next || next === row.title) return
    patchRow(row.id, { title: next })
    if (!rest) return host.notifyError(new Error('No backend connection'), 'Impossible de renommer')
    rest('/title', { method: 'POST', body: { session_id: row.id, title: next, ...(row.profile ? { profile: row.profile } : {}) } }).catch(err => {
      host.notifyError(err, 'Impossible de renommer')
      refreshRows()
    })
  }

  const setArchived = (id, profile, archived) =>
    rest('/archive', { method: 'POST', body: { session_id: id, archived, ...(profile ? { profile } : {}) } })

  const archiveRow = row => {
    if (!rest) return host.notifyError(new Error('No backend connection'), 'Impossible d’archiver')
    dropRow(row.id)
    setTree(t => ops.forgetSession(t, row.id))
    setArchived(row.id, row.profile, true)
      .then(() => host.notify({ kind: 'success', message: '« ' + (row.title || 'Conversation') + ' » archivée', durationMs: 2500 }))
      .catch(err => {
        host.notifyError(err, 'Impossible d’archiver')
        refreshRows()
      })
  }

  // Clore = archive + note the id in `closed` (layout.json), so the footer can
  // list it and reopen it. The title is cached locally: archived chats are not
  // in the session list any more.
  const closeRow = row => {
    if (!rest) return host.notifyError(new Error('No backend connection'), 'Impossible de clore')
    const title = row.title || row.preview || 'Sans titre'
    const nextTitles = { ...store.get(CLOSED_TITLES_KEY, {}), [row.id]: { title, profile: row.profile || null } }
    store.set(CLOSED_TITLES_KEY, nextTitles)
    setClosedTitles(nextTitles)
    dropRow(row.id)
    setTree(t => ops.closeSession(t, row.id, title))
    setArchived(row.id, row.profile, true)
      .then(() => host.notify({ kind: 'success', message: '« ' + title + ' » clos', durationMs: 2500 }))
      .catch(err => {
        host.notifyError(err, 'Impossible de clore')
        setTree(t => ops.reopenSession(t, row.id))
        refreshRows()
      })
  }

  const reopen = id => {
    if (!rest) return host.notifyError(new Error('No backend connection'), 'Impossible de rouvrir')
    const meta = closedTitles[id] || {}
    setTree(t => ops.reopenSession(t, id))
    setArchived(id, meta.profile, false)
      .then(() => {
        host.notify({ kind: 'success', message: '« ' + (meta.title || 'Conversation') + ' » rouverte', durationMs: 2500 })
        refreshRows()
      })
      .catch(err => {
        host.notifyError(err, 'Impossible de rouvrir')
        setTree(t => ops.closeSession(t, id))
      })
  }

  const menuFor = s => {
    const row = s.row
    const fid = folderOf(tree, new Set(tree.folders.map(f => f.id)), row.id)
    return [
      { label: s.pinned ? 'Retirer « en cours »' : 'Marquer en cours', icon: s.pinned ? 'pinned' : 'pin', onSelect: () => setTree(t => ops.togglePin(t, row.id)) },
      { label: 'Ouvrir dans un onglet', icon: 'split-horizontal', onSelect: () => openRow(row, 'tab') },
      { label: 'Renommer', icon: 'edit', onSelect: () => setEditing(row.id) },
      {
        submenu: 'Ranger dans…',
        icon: 'folder',
        items: flat.map(({ f, depth }) => ({
          label: f.name,
          icon: depth ? 'folder' : 'folder-library',
          indent: depth,
          disabled: f.id === fid,
          onSelect: () => setTree(t => ops.placeSession(t, row.id, f.id))
        }))
      },
      '-',
      { label: 'Clore', icon: 'check', onSelect: () => closeRow(row) },
      { label: 'Archiver', icon: 'archive', destructive: true, onSelect: () => archiveRow(row) }
    ]
  }

  const subjectRow = s => {
    const row = s.row
    const renaming = editing === row.id
    const color = orgColor(s.org) || 'var(--ui-text-quaternary, #777)'
    const what = s.general ? 'Général' : s.activity
    const sub = s.unsorted ? '' : single ? what || '—' : orgLabel(s.org.name) + (what ? ' · ' + what : '')
    const el = jsxs('div', {
      className: 'pfs-row' + (focused === row.id ? ' pfs-sel' : '') + (dateBucket(s.ms, now) === 'today' ? ' pfs-fresh' : ''),
      'data-subject': row.id,
      title: subjectTitle(s) + '\nClic : ouvrir · Ctrl+clic ou clic molette : nouvel onglet',
      onClick: e => {
        if (renaming) return
        openRow(row, e.ctrlKey || e.metaKey ? 'tab' : undefined)
      },
      onMouseDown: e => { if (e.button === 1) e.preventDefault() },
      onAuxClick: e => {
        if (e.button !== 1 || renaming) return
        e.preventDefault()
        e.stopPropagation()
        openRow(row, 'tab')
      },
      onDoubleClick: e => {
        e.stopPropagation()
        setEditing(row.id)
      },
      children: [
        jsx('span', { className: 'pfs-dot', style: { background: color } }, 'dot'),
        jsxs('div', {
          style: { minWidth: 0 },
          children: [
            renaming
              ? jsx(NameInput, { initial: row.title || '', onDone: v => { setEditing(null); if (v != null) renameRow(row, v) } }, 'edit')
              : jsxs('div', {
                  className: 'pfs-tt',
                  children: [
                    s.general ? jsx('span', { className: 'pfs-gico', title: 'Conversation générale', children: jsx(Codicon, { name: 'comment-discussion', size: '0.75rem' }) }, 'gi') : null,
                    jsx('span', { className: 'pfs-tx', children: (s.pinned ? '📌 ' : '') + subjectTitle(s) }, 'tx'),
                    s.unsorted ? jsx('span', { className: 'pfs-tri', children: 'à ranger' }, 'tri') : null,
                    tree.wait && tree.wait[row.id]
                      ? jsxs('span', {
                          className: 'pfs-wait' + (waitLate(tree.wait[row.id], now) ? ' pfs-late' : ''),
                          title: waitDetail(tree.wait[row.id], now),
                          children: [jsx(Codicon, { name: 'debug-pause', size: '0.625rem' }, 'i'), jsx('span', { children: waitShort(tree.wait[row.id].who) }, 'w')]
                        }, 'wait')
                      : null
                  ]
                }, 'tt'),
            sub ? jsx('div', { className: 'pfs-sub', children: sub }, 'sub') : null
          ]
        }, 'txt'),
        jsxs('div', {
          className: 'pfs-right',
          children: [
            jsx('span', { className: 'pfs-tm', children: timeLabel(s.ms, now) }, 'tm'),
            jsxs('span', {
              className: 'pfs-hv',
              children: [
                jsx('button', { type: 'button', className: 'pfs-ib', title: 'Clore', 'aria-label': 'Clore', onClick: e => { e.stopPropagation(); closeRow(row) }, children: jsx(Codicon, { name: 'check', size: '0.8125rem' }) }, 'c'),
                jsx('button', { type: 'button', className: 'pfs-ib', title: 'Archiver', 'aria-label': 'Archiver', onClick: e => { e.stopPropagation(); archiveRow(row) }, children: jsx(Codicon, { name: 'archive', size: '0.8125rem' }) }, 'a')
              ]
            }, 'hv')
          ]
        }, 'right')
      ]
    })
    return jsx(WithContextMenu, { items: menuFor(s), children: el }, 's:' + row.id)
  }

  // Company buttons (v0.7.1): the filter. Click = only this company, Ctrl/⌘ =
  // combine, click on the only active one = no filter. The dot = its General
  // chat was active today.
  const gens = roots.length
    ? jsx('div', {
        className: 'pfs-gens',
        children: roots.map(f => {
          const g = f.generalSession ? rowById.get(f.generalSession) : null
          const fresh = g && dateBucket(recencyMs(g), now) === 'today'
          const n = counts.get(f.id) || 0
          const on = orgs.has(f.id)
          return jsxs('div', {
            className: 'pfs-gen' + (on ? ' pfs-on' : orgs.size ? ' pfs-off' : ''),
            role: 'button',
            'aria-pressed': on,
            'data-org': f.id,
            title: f.name + ' · ' + n + ' sujet' + (n > 1 ? 's' : '') + (fresh ? ' · Général actif aujourd’hui' : '') + '\nClic : seulement ' + f.name + ' · Ctrl+clic : combiner',
            style: { color: orgColor(f) || undefined },
            onClick: e => setOrgs(toggleOrgFilter([...orgs], f.id, e.ctrlKey || e.metaKey)),
            children: [orgShort(f.name), fresh ? jsx('span', { className: 'pfs-nu' }, 'nu') : null]
          }, f.id)
        })
      }, 'gens')
    : null

  let body
  if (rows == null && !error) body = [jsx('div', { className: 'pfs-more', children: 'Chargement…' }, 'l')]
  else if (rows == null) body = [jsx('div', { className: 'pfs-more', children: 'Impossible de charger les conversations : ' + error }, 'e')]
  else {
    body = groups.flatMap(g => {
      const open = !!openGroups[g.key]
      const { shown, hidden } = shownInGroup(g, open)
      const toggle = () => setOpenGroups(o => ({ ...o, [g.key]: !o[g.key] }))
      return [
        jsxs('div', { className: 'pfs-grp', onClick: toggle, children: [jsx('span', { children: g.label }, 'l'), jsx('span', { children: g.rows.length }, 'n')] }, 'g:' + g.key),
        ...shown.map(subjectRow),
        hidden > 0 ? jsx('div', { className: 'pfs-more', onClick: toggle, children: shown.length ? '+ ' + hidden + ' autres' : 'Afficher les ' + hidden }, 'm:' + g.key) : null,
        open && g.limit !== Infinity && g.rows.length > g.limit ? jsx('div', { className: 'pfs-more', onClick: toggle, children: 'Replier' }, 'r:' + g.key) : null
      ]
    })
    if (!visible.length) body.push(jsx('div', { className: 'pfs-more', children: query.trim() ? 'Rien ne correspond à « ' + query.trim() + ' ».' : 'Aucune conversation.' }, 'none'))
  }

  const moreItems = [
    ...NAV.map(n => ({ label: n.label, icon: n.icon, onSelect: () => { try { n.run() } catch (e) { console.error('[pinned-folders] nav', e) } } })),
    '-',
    { label: 'Vue Dossiers', icon: 'list-tree', onSelect: () => onSwitch('dossiers') }
  ]

  return jsxs('div', {
    'data-pinned-folders': '',
    'data-pf-subjects': '',
    style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
    children: [
      jsx('style', { children: SUBJECTS_CSS }, 'css'),
      jsxs('div', {
        style: { display: 'flex', alignItems: 'center', gap: 2, padding: '8px 6px 2px 10px', flexShrink: 0 },
        children: [
          jsx('span', { style: { flex: 1, fontSize: '0.64rem', fontWeight: 600, letterSpacing: '0.16em', textTransform: 'uppercase', color: 'var(--theme-primary)' }, children: 'Sujets' }, 'label'),
          groupBy === 'status'
            ? jsxs('button', { type: 'button', className: 'pfs-back', title: 'Revenir à la grille', onClick: backToGrid, children: [jsx(Codicon, { name: 'arrow-left', size: '0.75rem' }, 'i'), jsx('span', { children: 'Grille' }, 't')] }, 'back')
            : jsx(IconButton, { icon: 'project', title: 'Ouvrir la grille', onClick: openGrid }, 'grid'),
          jsx(IconButton, { icon: 'list-tree', title: 'Revenir à la vue Dossiers', onClick: () => onSwitch('dossiers') }, 'sw'),
          jsx(RowMenu, { items: moreItems, icon: 'kebab-vertical', label: 'Plus' }, 'more')
        ]
      }, 'head'),
      jsxs('div', {
        style: { padding: '4px 10px 6px', display: 'flex', flexDirection: 'column', gap: 7, flexShrink: 0 },
        children: [
          jsxs('div', {
            style: { display: 'flex', gap: 6, alignItems: 'center' },
            children: [
              jsx('div', { style: { flex: 1, minWidth: 0, display: 'flex' }, children: jsx(SearchField, { placeholder: 'Chercher un sujet', value: query, onChange: setQuery, containerClassName: 'w-full' }) }, 's'),
              jsx('button', { type: 'button', className: 'pfs-new', onClick: () => host.newChat?.(), children: '+ Nouveau' }, 'n')
            ]
          }, 'r1'),
          gens
        ]
      }, 'top'),
      jsx('div', { style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '0 6px 8px' }, children: body }, 'list'),
      showClosed
        ? jsx('div', {
            className: 'pfs-closed',
            children: closed.length
              ? closed.map(id =>
                  jsxs('div', {
                    className: 'pfs-crow',
                    children: [
                      jsx(Codicon, { name: 'check', size: '0.75rem' }, 'i'),
                      jsx('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, children: closedTitles[id]?.title || id }, 't'),
                      jsx('button', { type: 'button', className: 'pfs-reopen', onClick: () => reopen(id), children: 'Rouvrir' }, 'b')
                    ]
                  }, id)
                )
              : jsx('div', { className: 'pfs-crow', children: 'Aucun sujet clos.' }, 'none')
          }, 'closed')
        : null,
      jsxs('div', {
        className: 'pfs-foot',
        children: [
          jsx('span', { children: visible.length + ' sujet' + (visible.length > 1 ? 's' : '') + ' ouvert' + (visible.length > 1 ? 's' : '') }, 'n'),
          jsx('span', { style: { cursor: 'pointer' }, onClick: () => setShowClosed(v => !v), children: 'Clos (' + closed.length + ') ' + (showClosed ? '▾' : '▸') }, 'c')
        ]
      }, 'foot')
    ]
  })
}

// The tab: Sujets by default, Dossiers one click away (stored per app).
function DossiersTab() {
  const [mode, setModeRaw] = useState(() => (store.get('mode', 'sujets') === 'dossiers' ? 'dossiers' : 'sujets'))
  const setMode = m => {
    setModeRaw(m)
    store.set('mode', m)
  }
  useEffect(() => onBus(ev => ev.type === 'subjects-focus' && setModeRaw('sujets')), [])
  return mode === 'dossiers' ? jsx(PinnedPane, { onSwitch: setMode }) : jsx(SubjectsPane, { onSwitch: setMode })
}

export default {
  id: 'pinned-folders',
  name: 'Pinned folders',
  description: 'A PINNED sidebar tab that files pinned chats into nested folders.',
  register(ctx) {
    store = ctx.storage
    os = ctx.os
    rest = typeof ctx.rest === 'function' ? ctx.rest : null
    // #full
    applyHideCore(store.get('hideCore', true))
    ctx.onDispose(() => applyHideCore(false))
    const noteFocus = id => id && !firstSeen.has(id) && firstSeen.set(id, Date.now())
    noteFocus(host.state.focusedStoredSessionId.get())
    ctx.onDispose(host.state.focusedStoredSessionId.listen(noteFocus))
    ctx.register({
      id: 'auto-pin',
      area: 'composer.middleware',
      data: { handler: onUserSend }
    })
    // #end
    ctx.register({
      id: 'pane',
      area: 'panes',
      title: 'Dossiers',
      data: {
        placement: 'left',
        width: '260px',
        collapsible: true,
        hideOnly: true,
        tabTitleText: () => 'Dossiers',
        dock: { pane: 'sessions', pos: 'center', enforce: true }
      },
      render: () => jsx(DossiersTab, {})
    })
    ctx.register({
      id: 'grid-open',
      area: 'palette',
      data: { id: 'pinned-folders.grid', label: 'Ouvrir la grille des conversations', keywords: ['grille', 'grid', 'sujets', 'conversations', 'statut'], run: () => openGrid() }
    })
    ctx.onDispose(() => closeGrid())
  }
}
