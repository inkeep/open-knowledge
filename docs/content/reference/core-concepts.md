---
title: Core concepts
icon: LuLightbulb
description: Where pages live, how links work and how to see who changed a page.
---

A brain is a collection of Markdown and MDX pages. You and your AI tools can edit the same pages. [Create your first brain](../get-started/quickstart.mdx) to try it.

## Three layers

Write in the editor or ask an agent to edit a page through MCP. If you've linked a folder, you can also open the file in a text editor.

```html preview
<div style="padding:18px">
  <div class="tl-surfaces" id="surf"></div>
  <div class="tl-arrows">↓&nbsp;&nbsp;&nbsp;↓&nbsp;&nbsp;&nbsp;↓</div>
  <div class="tl-files" id="files">
    <div class="tl-files-t">your-brain/ &middot; *.md</div>
    <div class="tl-files-s">Markdown and MDX</div>
  </div>
  <div class="cap">Edit the same pages in OpenKnowledge or through an agent.</div>
</div>
<style>
#surf{display:flex;flex-wrap:wrap;gap:8px}
#surf .s{flex:1;min-width:132px;border:1px solid var(--border);border-radius:12px;padding:11px 13px;background:var(--card);transition:border-color .3s,box-shadow .3s;cursor:pointer}
#surf .s .t{font-weight:600;font-size:13px}
#surf .s .d{color:var(--muted-foreground);font-size:11.5px;margin-top:2px}
#surf .s.on{border-color:var(--primary);box-shadow:0 0 0 3px var(--accent-soft)}
#surf .s.on .t{color:var(--accent-ink)}
.tl-arrows{text-align:center;color:var(--muted-foreground);font-size:15px;margin:9px 0}
.tl-files{border:1px dashed var(--border);border-radius:12px;padding:12px 14px;background:var(--card);text-align:center;transition:border-color .3s,box-shadow .3s}
.tl-files.on{border-color:var(--primary);border-style:solid;box-shadow:0 0 0 3px var(--accent-soft)}
.tl-files-t{font:600 13px ui-monospace,monospace}
.tl-files-s{color:var(--muted-foreground);font-size:11.5px;margin-top:2px}
.cap{margin-top:12px;color:var(--muted-foreground);font-size:12.5px}
@media (prefers-reduced-motion:reduce){#surf .s,.tl-files{transition:none}}
</style>
<script>
var data=[["The editor","WYSIWYG markdown, in the app"],["The knowledge engine","any AI agent, over MCP"],["Any text editor","in a linked folder"]];
var surf=document.getElementById("surf"),files=document.getElementById("files"),nodes=[];
data.forEach(function(s,i){
  var d=document.createElement("div");d.className="s";
  var t=document.createElement("div");t.className="t";t.textContent=s[0];
  var sub=document.createElement("div");sub.className="d";sub.textContent=s[1];
  d.appendChild(t);d.appendChild(sub);
  d.onclick=function(){pinned=true;set(i);};
  surf.appendChild(d);nodes.push(d);
});
var cur=0,pinned=false;
function set(i){cur=i;nodes.forEach(function(n,j){n.classList.toggle("on",j===i);});files.classList.add("on");setTimeout(function(){files.classList.remove("on");},650);}
set(0);
if(!matchMedia("(prefers-reduced-motion:reduce)").matches){setInterval(function(){if(!pinned)set((cur+1)%nodes.length);},1600);}
</script>
```

<Cards>
  <Card title="Editor" href="/docs/features/editor">
    Write, format and link pages.
  </Card>
  <Card title="MCP tools" href="/docs/reference/mcp">
    Let an agent search, read and edit pages.
  </Card>
  <Card title="Storage" href="#the-file-system-is-the-database">
    Choose where to keep your files.
  </Card>
</Cards>

## Where a brain stores its pages [#the-file-system-is-the-database]

- **Local brain.** Edit Markdown files in a folder you can track with Git. The database stores history separately, under `~/.openknowledge/brains/<brainId>/` by default.
- **Cloud brain.** Pages and history live online. [Sync a folder](../features/folder-sync.mdx) to work with a local copy.

See [Configuration](./configuration.mdx) for shared and device settings.

## Links and backlinks

If `plan.md` links to `budget.md`, OpenKnowledge adds a backlink on the budget page. Open that backlink to return to the plan.

Use relative Markdown links when sharing files with other apps.

| Target | Link |
| --- | --- |
| Same folder | `[Budget](./budget.md)` |
| Another folder one level up | `[Budget](../finance/budget.md)` |
| Path starting at the brain's root | `[Budget](/finance/budget.md)` |

In a [single-file session](/docs/features/editor#open-a-single-file), the file's folder is the root.

### How links resolve [#review-links-after-upgrading]

For a predictable result, use the full path with the exact spelling and extension. If a wiki link opens the wrong page, check these cases.

- `[[plan]]` prefers an exact match named `plan` before trying a Markdown extension.
- `[[plan.md]]` won't open `plan.mdx`. Include the folder if several files have the same name.
- `[[Reports]]` can open `reports/index.md` before `archive/reports.md`. OpenKnowledge checks a folder's index and same-named page before trying a filename elsewhere.
- In `![Cat](./Images/cat.png)`, the folder's case must match. A wiki embed such as `![[Images/cat.png]]` ignores case across the whole path.

Open the link or ask an agent to check its destination with `links` and `list_forward`. A link to the wrong page won't appear in the broken link list.

```html preview
<div style="padding:18px">
  <div id="lb"></div>
  <div class="cap">Write the link once; OpenKnowledge records the backlink on the target for you.</div>
</div>
<style>
#lb{display:flex;flex-wrap:wrap;gap:10px;align-items:stretch}
#lb .card{flex:1;min-width:150px;border:1px solid var(--border);border-radius:12px;padding:12px 13px;background:var(--card)}
#lb .card .t{font:600 12.5px ui-monospace,monospace}
#lb .row{font-size:12px;margin-top:8px;color:var(--muted-foreground);opacity:0;transform:translateY(3px);transition:opacity .4s,transform .4s}
#lb .row.on{opacity:1;transform:none}
#lb .row .k{color:var(--accent-ink);font-weight:600}
#lb .mid{align-self:center;color:var(--muted-foreground);font-size:12px;text-align:center;min-width:104px}
#lb .mid .b{margin-top:6px;opacity:0;transform:translateY(3px);transition:opacity .4s,transform .4s}
#lb .mid .b.on{opacity:1;transform:none;color:var(--primary);font-weight:600}
.cap{margin-top:12px;color:var(--muted-foreground);font-size:12.5px}
@media (prefers-reduced-motion:reduce){#lb .row,#lb .mid .b{transition:none}}
</style>
<script>
document.getElementById("lb").innerHTML=
  '<div class="card"><div class="t">login.md</div><div class="row on"><span class="k">link &rarr;</span> [Sessions](./sessions.md)</div></div>'
 +'<div class="mid"><div>you write<br>one link</div><div class="b" id="b">&#x21A9; inverse recorded</div></div>'
 +'<div class="card"><div class="t">sessions.md</div><div class="row" id="bkrow"><span class="k">backlink &larr;</span> login.md</div></div>';
var b=document.getElementById("b"),bk=document.getElementById("bkrow");
function cycle(){b.classList.remove("on");bk.classList.remove("on");setTimeout(function(){b.classList.add("on");},500);setTimeout(function(){bk.classList.add("on");},900);}
cycle();
if(!matchMedia("(prefers-reduced-motion:reduce)").matches)setInterval(cycle,3200);
</script>
```

## The well-connected knowledge base

Link related pages so readers and [agents searching the brain](./agentic-search.mdx) can follow a decision back to its sources.

### Backlinks

Check the backlinks on a page before changing it. They show which other pages refer to it.

### The link-graph tools

Use the [`links` tool](./mcp.mdx#link-reads) with one of these operations.

| Operation | What it finds |
| --- | --- |
| `list_dead` | Links to missing pages. |
| `list_orphans` | Pages with no incoming links. |
| `list_hubs` | The most frequent link targets, including folders and missing pages. |

```html preview
<div style="padding:18px">
  <div id="gt-tabs" class="gt-tabs"></div>
  <div id="gt-nodes" class="gt-nodes"></div>
  <div id="gt-cap" class="cap"></div>
</div>
<style>
.gt-tabs{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
.gt-tabs .tab{font:600 11.5px ui-monospace,monospace;border:1px solid var(--border);border-radius:999px;padding:4px 11px;background:var(--card);color:var(--muted-foreground);cursor:pointer;transition:border-color .3s,background .3s,color .3s}
.gt-tabs .tab.on{border-color:var(--primary);background:var(--accent-soft);color:var(--accent-ink)}
.gt-nodes{display:flex;flex-wrap:wrap;gap:8px}
.gt-nodes .n{border:1px solid var(--border);border-radius:10px;padding:8px 11px;background:var(--card);font:12.5px ui-monospace,monospace;color:var(--muted-foreground);transition:border-color .3s,box-shadow .3s,color .3s}
.gt-nodes .n.hot{border-color:var(--primary);box-shadow:0 0 0 3px var(--accent-soft);color:var(--accent-ink)}
.gt-nodes .n .tag{display:block;font:11px system-ui;margin-top:2px;color:var(--primary)}
.cap{margin-top:12px;color:var(--muted-foreground);font-size:12.5px;min-height:1.2em}
@media (prefers-reduced-motion:reduce){.gt-tabs .tab,.gt-nodes .n{transition:none}}
</style>
<script>
var nodes=["README.md","auth.md","tokens.md","draft.md","old-notes.md"];
var views=[
 {k:"dead",hot:{1:"&rarr; missing.md &#x2717;"},cap:"dead: links pointing at documents that don't exist."},
 {k:"orphans",hot:{3:"nothing links here"},cap:"orphans: documents nothing links to."},
 {k:"hubs",hot:{0:"most linked-to"},cap:"hubs: the natural centers of gravity."}
];
var tabsEl=document.getElementById("gt-tabs"),nodesEl=document.getElementById("gt-nodes"),capEl=document.getElementById("gt-cap"),tabs=[];
views.forEach(function(v,i){var t=document.createElement("div");t.className="tab";t.textContent=v.k;t.onclick=function(){pinned=true;set(i);};tabsEl.appendChild(t);tabs.push(t);});
function set(i){var v=views[i];tabs.forEach(function(t,j){t.classList.toggle("on",j===i);});nodesEl.innerHTML=nodes.map(function(n,j){var tag=v.hot[j]?'<span class="tag">'+v.hot[j]+'</span>':'';return '<div class="n'+(v.hot[j]?' hot':'')+'">'+n+tag+'</div>';}).join("");capEl.innerHTML=v.cap;}
var cur=0,pinned=false;set(0);
if(!matchMedia("(prefers-reduced-motion:reduce)").matches)setInterval(function(){if(!pinned){cur=(cur+1)%views.length;set(cur);}},2400);
</script>
```

### Cite sources [#closed-loop-grounding]

For example, save meeting notes in the brain and link to them from the decision page. See the [LLM wiki](../workflows/karpathy-llm-wiki.mdx) and [entity vault](../workflows/entity-vault.mdx) workflows.

## Attribution and collaboration

The [timeline](../features/timeline-and-recovery.mdx) shows which person or agent changed a page. Edits without an author appear as **Unknown**. Compare versions there or restore an earlier one.

```html preview
<div style="padding:18px">
  <div id="attr"></div>
  <div class="cap">The timeline shows who changed a page.</div>
</div>
<style>
#attr{display:flex;flex-direction:column;gap:6px}
#attr .e{display:flex;align-items:center;gap:10px;border:1px solid var(--border);border-radius:10px;padding:9px 12px;background:var(--card);transition:border-color .3s,box-shadow .3s}
#attr .e.on{border-color:var(--primary);box-shadow:0 0 0 3px var(--accent-soft)}
#attr .who{font:600 11px ui-monospace,monospace;border-radius:999px;padding:2px 9px;white-space:nowrap}
#attr .who.h{background:var(--accent-soft);color:var(--accent-ink)}
#attr .who.a{border:1px solid var(--border);color:var(--muted-foreground)}
#attr .sha{font:11.5px ui-monospace,monospace;color:var(--muted-foreground)}
#attr .msg{font-size:12.5px}
.cap{margin-top:12px;color:var(--muted-foreground);font-size:12.5px}
@media (prefers-reduced-motion:reduce){#attr .e{transition:none}}
</style>
<script>
var log=[
 ["a","agent:claude","09:00","Drafted the overview"],
 ["h","you","09:15","Fixed the token-refresh race"],
 ["a","agent:cursor","09:30","Linked auth.md &rarr; tokens.md"],
 ["h","you","09:45","Promoted to canonical"]
];
document.getElementById("attr").innerHTML=log.map(function(r){return '<div class="e"><span class="who '+r[0]+'">'+r[1]+'</span><span class="sha">'+r[2]+'</span><span class="msg">'+r[3]+'</span></div>';}).join("");
var rows=document.getElementById("attr").querySelectorAll(".e"),cur=0;
function tick(){rows.forEach(function(x,j){x.classList.toggle("on",j===cur);});cur=(cur+1)%rows.length;}
tick();
if(!matchMedia("(prefers-reduced-motion:reduce)").matches)setInterval(tick,1600);
</script>
```
