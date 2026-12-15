# Translation glossary

The locked vocabulary for OpenKnowledge's interface copy. Every catalog under
`src/locales/` uses these forms for these nouns, in every message that mentions them.

Terminology drift is the failure mode that structural checks cannot see: a catalog that
renders *document* as three different words is still 100% complete, still passes the
empty-`msgstr` gate, and still reads as sloppy to the one person who can tell. Most of the
strings here are written by a coding agent following
[`translate-ui-strings`](../../../../plugins/ok/skills/translate-ui-strings/SKILL.md), across
many sessions and models, so the vocabulary has to be pinned somewhere rather than re-derived
each time.

The term list is deliberately small, a few hundred cells against ~5,500 catalog entries
per locale. It is the one artifact in this system short enough for a native speaker to review end
to end, which is what makes it worth more than the same effort spread over the catalogs.
That review, and which locales have actually had one, is [`REVIEW.md`](./REVIEW.md).

## Never translated

These carry through every locale byte-for-byte:

- **OpenKnowledge** — the product name.
- **Markdown**, **Git**, **GitHub**, **MCP**, **YAML**, **JSON**, **PATH** — proper nouns and
  format names.
- **PowerShell**, **PowerShell 7**, **Windows PowerShell**, **Git Bash** — Windows shell product
  names. **Command Prompt** is not on this list: Windows ships it under a localized name (`es`
  Símbolo del sistema, `fr` Invite de commandes), so translate it to the name Windows shows.
- **Program Files** — the Windows install folder, named as its path reads (`C:\Program Files`)
  in every Windows language. **the Windows folder** and **your user folder** are descriptions,
  so translate them, keeping **Windows** as written.
- **frontmatter** — names a Markdown construct, the way `<head>` names an HTML one. There is no
  settled translation in any of the fourteen locales, so fourteen inventions is the likely
  outcome of translating it. Gloss it on first use if a sentence needs the help; do not replace
  it.
- **ICU placeholders** — `{name}`, `{count}`, `#` inside a plural. Renaming one silently breaks
  the substitution; the string compiles and renders the literal brace text.
- **Command names, flags, and machine-readable output** — the CLI surface is permanently
  English so scripts keep working under a non-C locale.

## Registers

Two adjectives recur across the connection and sync notices, and both invite a stronger
rendering than the English carries. Settle them here rather than per-PR.

- **safe** (as in *your changes are safe on this device*) may render as *safely saved* or
  *safely stored* where the bare adjective reads stilted — `ko` 안전하게 보관됩니다, `pl` bezpiecznie
  zapisane, `zh-Hans` 已安全保存, `zh-Hant` 已安全儲存, `ar` محفوظة بأمان, `bn` নিরাপদে সংরক্ষিত,
  `ur` محفوظ, `ru` надёжно сохранены. The
  stronger form is accurate: edits are durable in IndexedDB plus the replay outbox before any
  notice mentions them. Locales where the weaker adjective reads naturally (`es` a salvo,
  `fr` en sécurité, `hi` सुरक्षित, `id` aman, `pt-BR` seguras) keep it.
- **lost** (as in *Connection lost*) is the connection, never the user's work. No locale may
  render it in a way that could read as content loss.

## The nouns

| Term | `es` | `fr` | `pt-BR` | `id` |
| --- | --- | --- | --- | --- |
| document | documento | document | documento | dokumen |
| folder | carpeta | dossier | pasta | folder |
| folder overview | vista general de la carpeta | synthèse du dossier | visão geral da pasta | ikhtisar folder |
| workspace | espacio de trabajo | espace de travail | espaço de trabalho | ruang kerja |
| brain | cerebro | cerveau | cérebro | otak |
| knowledge base | base de conocimiento | base de connaissances | base de conhecimento | basis pengetahuan |
| wiki-link | enlace wiki | lien wiki | link wiki | tautan wiki |
| agent | agente | agent | agente | agen |
| checkpoint | punto de control | point de contrôle | ponto de verificação | titik pemeriksaan |
| branch | rama | branche | ramo | cabang |
| sync trash | papelera de sincronización | corbeille de synchronisation | lixeira de sincronização | tempat sampah sinkronisasi |
| background process | proceso en segundo plano | processus d’arrière-plan | processo em segundo plano | proses latar belakang |
| menu bar | barra de menús | barre des menus | barra de menus | bilah menu |
| system tray | bandeja del sistema | zone de notification | bandeja do sistema | baki sistem |
| seat | puesto | siège | assento | kursi |
| slug | slug | slug | slug | slug |
| mirror | espejo | miroir | espelho | cermin |
| mirror source | origen del espejo | source du miroir | fonte do espelho | sumber cermin |
| profile picture | foto de perfil | photo de profil | foto de perfil | foto profil |
| This Mac | Este Mac | Ce Mac | Este Mac | Mac Ini |
| This PC | Este equipo | Ce PC | Este PC | PC ini |
| This computer | Este equipo | Cet ordinateur | Este computador | Komputer ini |

| Term | `zh-Hans` | `zh-Hant` | `hi` | `bn` |
| --- | --- | --- | --- | --- |
| document | 文档 | 文件 | दस्तावेज़ | নথি |
| folder | 文件夹 | 資料夾 | फ़ोल्डर | ফোল্ডার |
| folder overview | 文件夹总览 | 資料夾總覽 | फ़ोल्डर का सिंहावलोकन | ফোল্ডারের সংক্ষিপ্তসার |
| workspace | 工作区 | 工作區 | कार्यक्षेत्र | ওয়ার্কস্পেস |
| brain | 大脑 | 大腦 | ब्रेन | ব্রেইন |
| knowledge base | 知识库 | 知識庫 | ज्ञान आधार | জ্ঞানভাণ্ডার |
| wiki-link | 维基链接 | 維基連結 | विकी लिंक | উইকি লিংক |
| agent | 智能体 | 智慧代理 | एजेंट | এজেন্ট |
| checkpoint | 检查点 | 檢查點 | चेकपॉइंट | চেকপয়েন্ট |
| branch | 分支 | 分支 | ब्रांच | ব্রাঞ্চ |
| sync trash | 同步回收站 | 同步垃圾桶 | सिंक ट्रैश | সিঙ্ক ট্র্যাশ |
| background process | 后台进程 | 背景程序 | बैकग्राउंड प्रोसेस | ব্যাকগ্রাউন্ড প্রসেস |
| menu bar | 菜单栏 | 選單列 | मेन्यू बार | মেনু বার |
| system tray | 系统托盘 | 系統匣 | सिस्टम ट्रे | সিস্টেম ট্রে |
| seat | 席位 | 席位 | सीट | সিট |
| slug | URL 标识 | URL 代稱 | स्लग | স্লাগ |
| mirror | 镜像 | 鏡像 | मिरर | মিরর |
| mirror source | 镜像来源 | 鏡像來源 | मिरर स्रोत | মিরর উৎস |
| profile picture | 头像 | 頭像 | प्रोफ़ाइल फ़ोटो | প্রোফাইল ছবি |
| This Mac | 本机 | 這台 Mac | यह Mac | এই Mac |
| This PC | 此电脑 | 此電腦 | यह PC | এই PC |
| This computer | 此电脑 | 這部電腦 | यह कंप्यूटर | এই কম্পিউটার |

| Term | `ar` | `ur` |
| --- | --- | --- |
| document | مستند | دستاویز |
| folder | مجلد | فولڈر |
| folder overview | نظرة عامة على المجلد | فولڈر کا جائزہ |
| workspace | مساحة العمل | ورک اسپیس |
| brain | دماغ | دماغ |
| knowledge base | قاعدة المعرفة | نالج بیس |
| wiki-link | رابط ويكي | وکی لنک |
| agent | وكيل | ایجنٹ |
| checkpoint | نقطة تحقق | چیک پوائنٹ |
| branch | فرع | برانچ |
| sync trash | سلة مهملات المزامنة | مطابقت پذیری کی ردی کی ٹوکری |
| background process | العملية الخلفية | بیک گراؤنڈ پروسیس |
| menu bar | شريط القوائم | مینو بار |
| system tray | علبة النظام | سسٹم ٹرے |
| seat | مقعد | سیٹ |
| slug | معرّف URL | سلگ |
| mirror | مرآة | مرر |
| mirror source | مصدر المرآة | مرر کا ماخذ |
| profile picture | صورة الملف الشخصي | پروفائل تصویر |
| This Mac | هذا الـ Mac | یہ Mac |
| This PC | هذا الكمبيوتر | یہ PC |
| This computer | هذا الكمبيوتر | یہ کمپیوٹر |

| Term | `ko` | `pl` | `ru` |
| --- | --- | --- | --- |
| document | 문서 | dokument | документ |
| folder | 폴더 | folder | папка |
| folder overview | 폴더 개요 | przegląd folderu | обзор папки |
| workspace | 워크스페이스 | obszar roboczy | рабочее пространство |
| brain | 브레인 | mózg | мозг |
| knowledge base | 지식 베이스 | baza wiedzy | база знаний |
| wiki-link | 위키 링크 | link wiki | вики-ссылка |
| agent | 에이전트 | agent | агент |
| checkpoint | 체크포인트 | punkt kontrolny | контрольная точка |
| branch | 브랜치 | gałąź | ветка |
| sync trash | 동기화 휴지통 | kosz synchronizacji | корзина синхронизации |
| background process | 백그라운드 프로세스 | proces w tle | фоновый процесс |
| menu bar | 메뉴 막대 | pasek menu | строка меню |
| system tray | 시스템 트레이 | zasobnik systemowy | область уведомлений |
| seat | 시트 | miejsce | место |
| slug | 슬러그 | slug | слаг |
| mirror | 미러 | lustro | зеркало |
| mirror source | 미러 소스 | źródło lustra | источник зеркала |
| profile picture | 프로필 사진 | zdjęcie profilowe | фото профиля |
| This Mac | 이 Mac | Ten Mac | Этот Mac |
| This PC | 이 PC | Ten komputer | Этот компьютер |
| This computer | 이 컴퓨터 | Ten komputer | Этот компьютер |

## Why these forms

- **brain** is the top-level container a workspace holds. It is the product's own name for
  that container, so every locale keeps one fixed word for it, and a brain stored as files on
  this computer is still a brain, never a folder. English interface copy, Cloud API routes, MCP
  tools and the Cloud CLI name the container *brain* (some internal code identifiers still use
  *project*). Avoid pairing personal possessives such as *your brains* or *their brains* with the
  plural, since they read as anatomical idioms in English and in locales that translate *brain*
  literally.
  `ko`, `hi` and `bn` transliterate the English word, as their software vocabulary does for
  other product nouns. `ru` takes мозг, the literal word, as `pl` takes mózg; no native reader
  has checked that choice yet.
- **account** has no row above because only `ru` pins it so far: `ru` says аккаунт for a person's
  OpenKnowledge sign-in account, and keeps учётная запись for an operating-system user account,
  as macOS names it.
- **document / folder** follow each locale's own file-manager vocabulary rather than a
  transliteration, because users meet those words in their OS before they meet them here.
  `zh-Hant` takes 文件 (the Taiwanese reading of *document*) where `zh-Hans` takes 文档 — the
  two scripts genuinely diverge here, which is the whole reason they are separate catalogs.
- **folder overview** names the in-app view of a folder, distinct from opening a disk folder, a preview, or a summary. The graph tooltip and selection card use this term for the destination.
- **mirror / mirror source** name the Mirror and Mirror Source blocks. Each locale uses the
  word its Mirror chips already show, so the chip and the caption beside it name one thing.
- **branch** takes the form each language's own Git translation uses (`rama`, `branche`, `ramo`,
  `cabang`, `gałąź`, `ветка`, 分支), so a user reading OpenKnowledge and reading `git status` sees one
  word.
- **agent** means an AI agent, not a network proxy. `zh-Hans` 智能体 and `zh-Hant` 智慧代理 are
  the current AI-context readings; 代理 alone would read as *proxy*.
- **checkpoint** is a saved state, not a security post — Arabic takes نقطة تحقق rather than
  نقطة تفتيش for that reason.
- **knowledge base** is the user's own collection of notes. Where a native compound exists and
  reads naturally it wins over a transliteration; `ur` keeps the transliteration because the
  native compound is not in common software use.
- **background service** is the pty-host utility process that backs a terminal. The
  OpenKnowledge server is a different process on a different path and is never what this
  wording refers to. The product already says *the agent service* and *the
  OpenKnowledge server* for adjacent concepts, so this one is pinned to keep a fourth name
  from appearing: user-facing terminal copy says *background service*, never *server*,
  *helper process*, or *host*.
- **sync trash** is the folder the sync daemon owns, where it keeps files that sync removed. It
  is never the operating system's Trash or Recycle Bin. Every rendering keeps the *sync*
  qualifier, so the trash word never stands alone where it would read as the OS one. The
  renderings are the ones the `asset-trashed` notice and the *Moved to the sync trash* row
  already ship.
- **background process** is the OpenKnowledge Cloud process that keeps folder sync and the
  shared MCP server running after the window closes. It is not the terminal's *background
  service* above, and it is never the app itself: copy says what the background process does,
  never that *OpenKnowledge keeps running in the menu bar*.
- **menu bar** and **system tray** are where the background process shows its icon: the menu
  bar on macOS, the system tray on Windows and Linux. Each locale uses its OS's own name for
  the area, which is why `fr` says *zone de notification* rather than a literal tray.
- **seat** is one person's place in a workspace's paid Teams subscription. Seats follow the
  members: each person who joins adds one and each person removed frees one, so nobody buys a
  number of them. It is never a chair or a seat in a room, and never a licence key.
- **slug** is the lowercase, hyphenated part of a brain or workspace URL that a person picks,
  such as `handbook` in `acme/handbook`. Most locales keep the word or transliterate it, as
  their web tools do. `zh-Hans`, `zh-Hant` and `ar` have no settled loanword, so they say
  *URL identifier*. `pl` declines it (*sluga*). An *address* is the whole URL, such as the
  Brain URL or the MCP address, and a slug is one segment of it, so a label for the segment
  a person types says slug, never address. The exception is a box shown after the rest of its
  address, as in brain General's **Edit URL**, which is labelled *URL*: the visible prefix
  shows which part the person types.
- **profile picture** is the small picture beside a person's name: the one from the Google or
  GitHub account they sign in with, or their initial when they show none. Each locale uses the
  term its own Google and GitHub settings use. `zh-Hans` and `zh-Hant` use 头像 and 頭像, the
  word their avatar settings show, rather than a longer literal rendering. It is never a
  photo in a document or a published page.
- **This Mac**, **This PC** and **This computer** name this computer as a place, as in the
  workspace switcher: *This Mac* on macOS, *This PC* on Windows and *This computer* on Linux.
  *This Mac* takes the words of each locale's *About This Mac* menu item, so `zh-Hans` says
  本机 and `id` keeps Apple's capital in *Mac Ini*. *This PC* takes the name Windows 11's File
  Explorer gives that location in the locale, so `ar` says هذا الكمبيوتر and `id` *PC ini*.
  `bn` and `ur` for the Mac, and `hi`, `bn` and `ur` for the PC, keep *Mac* or *PC* in the
  locale's own word order until a native reader checks them. *This computer* takes a
  word the catalog's sentences already use for the machine: `zh-Hans` says 此电脑, though its
  sentences more often say 这台电脑, and `zh-Hant` says 這部電腦. These are labels: a sentence about the
  machine says *this device*.
- **Follow** is the pull-only sync mode. Korean uses 팔로우 consistently rather than mixing the
  English label with 따라오기.

## Changing an entry

A locked term is only worth locking if it stops moving. Changing one means sweeping every
message in that locale that uses it, in the same change — otherwise the catalog holds two
words for one concept, which is worse than either word alone. Adding a row is cheap; retiring
one is not.
