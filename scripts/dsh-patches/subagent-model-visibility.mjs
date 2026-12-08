#!/usr/bin/env node
/* subagent-model-visibility patch
 * Re-apply after every "npm i -g @deepseek-ai/dsh" (installed bundles are overwritten on upgrade).
 * 1. The composer of a subagent conversation shows the child's model and effort read-only (it was hidden).
 * 2. Subagent catalog rows show each child's model next to its agent name.
 * 3. The subagent tool description tells the parent to pick a route per task.
 * Idempotent: an already-applied edit is skipped; an older version of an edit fails (reinstall DSH, then rerun).
 * Nothing is written unless every edit matches. Usage: node subagent-model-visibility.mjs
 */
import { readFileSync, writeFileSync, renameSync } from 'node:fs'

const root = process.env.DSH_ROOT ?? '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai'
const mark = id => '/*dsh-patch:subagent-model:' + id + '*/'
const J = '(0,react_jsx_runtime.jsx)'
const JS = '(0,react_jsx_runtime.jsxs)'
const C = 'ModelSelect_module_css_default'
const MS = root + '/dsh-client-ui-model-selection/lib/client.js'

const edits = [
  {
    id: 'ms-directory', file: MS,
    // A read-only subagent session has no route until its first request; never show the global default as its model.
    find: 'const selection=projected.next??catalog.value.default;',
    replace: 'if(projected.next==null&&!this.available()){this.store.set({current:null,routable:null,groups:catalog.value.groups,failures:catalog.value.failures,status:"ready",pending:null,error:null});return}const selection=projected.next??catalog.value.default;',
  },
  {
    id: 'ms-early-return', file: MS,
    // Keep the early exit only while no route is known; the read-only label renders once renderModelLabel exists.
    find: 'if(!available)return null;',
    replace: 'if(!available&&state.current==null)return null;',
  },
  {
    id: 'ms-readonly', file: MS,
    find: 'let itemIndex=0;let modelIndex=0;',
    replace: 'if(!available){const roRoute=state.current;'
      + 'const roName=currentChoice===void 0?roRoute.model:currentChoice.model.name;'
      + 'const roEffort=(currentChoice===void 0?roRoute.reasoningEffort:effortLabel)||void 0;'
      + 'const roText=roEffort===void 0?roName:roName+" \u00b7 "+roEffort;'
      + 'return ' + J + '("div",{ref:rootRef,className:' + C + '.root,children:' + JS + '("span",{className:' + C + '.trigger,style:{cursor:"default",background:"transparent"},role:"note","aria-label":roText,title:roText,"data-subagent-model":"",children:['
      + J + '(_deepseek_ai_dsh_client_ui_primitives.IconDataOutlineRegular,{className:' + C + '.triggerIcon,size:16}),'
      + J + '("span",{className:' + C + '.triggerLabel,children:currentChoice===void 0?roName:renderModelLabel(currentChoice.group.provider,currentChoice.model,"trigger",true)}),'
      + 'roEffort!==void 0&&' + J + '("span",{className:' + C + '.triggerEffort,children:roEffort})'
      + ']})})}let itemIndex=0;let modelIndex=0;',
  },
  {
    id: 'catalog-row', file: root + '/dsh-client-ui-subagent/lib/client.js',
    find: 'const secondaryLabel=description?name:void 0;',
    replace: 'const childRoute=summary?.projectionValues?.modelSelection?.next;'
      + 'const childModel=childRoute==null?void 0:childRoute.model+(childRoute.reasoningEffort?" ("+childRoute.reasoningEffort+")":"");'
      + 'const secondaryLabel=[description?name:void 0,childModel].filter(value=>value!==void 0).join(" \u00b7 ")||void 0;',
  },
  {
    id: 'tool-guidance', file: root + '/dsh-tool-subagent/lib/index.js',
    find: 'const selectionDescription = providerRouteDefaults !== void 0 ? " Omit \u0060provider\u0060, \u0060model\u0060, and \u0060reasoning_effort\u0060 to use child defaults, falling back to this backend\'s route defaults." : " Omit \u0060provider\u0060, \u0060model\u0060, and \u0060reasoning_effort\u0060 to use child defaults, falling back to compatible parent values.";',
    // Forked children reuse the parent's cached prefix, so only fresh children are pushed to pick a route.
    replace: 'const selectionGuidance = subagentProvider.inheritsParentContext ? "" : " Pick \u0060provider\u0060 and \u0060model\u0060 for each child to fit its task; call \u0060list_subagent_models\u0060 once when you do not know the authorized routes. Prefer a fast, inexpensive model for lookups, searches, summaries, and mechanical edits; the strongest model for design, hard debugging, and final review; and a different model family than your own for independent reviews or second opinions. When the model lists reasoning efforts, use a low one for simple work and a high one for hard reasoning; otherwise omit \u0060reasoning_effort\u0060.";\n'
      + '\t\tconst selectionDescription = selectionGuidance + (providerRouteDefaults !== void 0 ? " Omit \u0060provider\u0060, \u0060model\u0060, and \u0060reasoning_effort\u0060 to use child defaults, falling back to this backend\'s route defaults." : " Omit \u0060provider\u0060, \u0060model\u0060, and \u0060reasoning_effort\u0060 to use child defaults, falling back to compatible parent values.");',
  },
]

let failed = false
const originals = new Map()
const contents = new Map()
const dirty = new Set()
for (const edit of edits) {
  const replace = mark(edit.id) + edit.replace
  if (!originals.has(edit.file)) {
    try { originals.set(edit.file, readFileSync(edit.file, 'utf8')) }
    catch (error) { console.error('FAIL: cannot read ' + edit.file + ': ' + error.message); failed = true; continue }
    contents.set(edit.file, originals.get(edit.file))
  }
  const text = contents.get(edit.file)
  if (text.includes(replace)) { console.log('skip (applied): ' + edit.id); continue }
  if (originals.get(edit.file).includes(mark(edit.id))) { console.error('FAIL: an older ' + edit.id + ' edit is present; reinstall DSH, then rerun'); failed = true; continue }
  const count = text.split(edit.find).length - 1
  if (count !== 1) { console.error('FAIL: ' + edit.id + ' expected 1 match, found ' + count + ' (DSH upgraded?)'); failed = true; continue }
  contents.set(edit.file, text.replace(edit.find, () => replace))
  dirty.add(edit.file)
  console.log('patched: ' + edit.id)
}
if (failed) { console.error('nothing written'); process.exit(1) }
for (const file of dirty) {
  writeFileSync(file + '.dsh-patch-tmp', contents.get(file))
  renameSync(file + '.dsh-patch-tmp', file)
}
