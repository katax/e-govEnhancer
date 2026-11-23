# コード全体の効率・高速化余地の確認（2026-11-22）

## 1. 対象と方法

- **対象**：作業ツリー（未コミット変更を含む v2.7.2 相当）。
  - 実行用 JavaScript：`content.js`、`viewer.js`、`popup.js`、`options.js`、`background.js`、`content-controller.js`、`inyo-dialog-bridge.js`、`shared/*.js`。約2.2万行。
  - 関連する HTML／CSS、`manifest.json`、`tools/package-extension.ps1`、`data/` の同梱データ。
- **方法**：6つの範囲に分けてコードを読み、静的に解析した。範囲は content.js 前半、content.js 後半、viewer.js、shared、background＋キャッシュ層、popup／options／配布物。主要な指摘は、該当行をあらためて開いて内容を確認した。
- **実測はしていない**：この環境には node がないため、テストもベンチマークも実行していない。重大度は、コードの構造と、大規模法令（民法・会社法。条・項・号が数千〜1万要素）での実行回数から見積もった。
- **過去レビューとの関係**：`2026-10-25-efficiency-review.md` と `2026-11-02-code-efficiency-review.md` で対応済みの項目は再掲しない。残っている項目は「既知」と付けた。

### 重大度と確度の付け方

| 表記 | 意味 |
|---|---|
| 高 | 通常の利用（法令を開く、スクロールする、ショートカットを使う）で、体感できる遅延や不要な負荷が起き得る |
| 中 | 特定の操作や特定のデータ量で目立つ。あるいは常時発生するが、1回あたりのコストは中程度 |
| 低 | 局所的、または影響が小さい。保守性の改善が主な効果 |
| 確実 | 無駄な処理が起きることを、コードで確認した |
| 可能性あり | 処理は確認したが、体感できるかどうかは環境やデータ次第 |

---

## 2. 要約：優先して対応すべきもの

小さな変更で効果が大きいと見込まれるものから並べる。

| # | 内容 | 場所 | 重大度 | 変更の規模 |
|---|---|---|---|---|
| ★ | **（実測で判明）** Lite の sticky 見出し計算が、祖先ごとに `querySelector(':scope > …')` で部分木全体を走査している。これだけで Lite 描画の約8割（民法 約2.2秒、会社法 約5.8秒）を占め、リサイズのたびにも同じだけ止まる | `viewer.js:1539-1550` | 最高 | 小（約100倍速くなることを確認済み） |
| 1 | webNavigation／tabs.onRemoved をフィルタなしで登録している。そのため、無関係なサイトの遷移やタブを閉じる操作でも Service Worker（SW）が起動する | `shared/normal-cache-fallback-background.js:109-118` | 高 | 小（filter を付ける） |
| 2 | SW が起動するたびに、旧キャッシュの delete と storage.local.set を実行している | `background.js:46-48, 73-81` | 中 | 小 |
| 3 | 法令キャッシュの読み取り（GET）まで、全体ロックの中で直列に処理している。SW 再起動後の最初の保存では、2N 回の直列 match も走る | `shared/egov-shared.js:26-55, 115-141`、`normal-response-cache-background.js:68-88` | 高 | 中 |
| 4 | Lite でキャッシュがない法令を開くと、表示前にキャッシュ保存（trim、JSON化、SHA-256、put）の完了を待つ | `viewer.js:1655-1657`、`background.js:865-867` | 中〜高 | 小 |
| 5 | 定義キャッシュの open() で、毎ページ本文の innerHTML を2回シリアライズし、SHA-256 も計算する。書き込みは毎回レコード全体を送るので、総量が O(N²) になる。キャッシュも無制限に増える | `shared/definition-cache.js:87-126`、`definition-cache-background.js` | 中〜高 | 中 |
| 6 | Lite で全条・項・号にブックマーク用ボタンを一括生成している（ブックマークが0件でも生成する） | `viewer.js:3900-3919` | 高 | 中 |
| 7 | Lite の描画（解析、文字列生成、innerHTML、索引作成、リンク化、ボタン生成）がすべて1つの同期タスクで走る | `viewer.js:1553-1584` | 高（未計測） | 大 |
| 8 | ハイライト用 MutationObserver が、ハイライト0件でも DOM 変更のたびにレイアウトを照会する。1件以上あれば全件を再検証する | `content.js:1146-1174`、`shared/text-highlights.js:1473-1478` | 中〜高 | 小〜中 |
| 9 | Ctrl+Shift+E で検索ポップアップを開くたびに SW を経由する | `manifest.json` commands、`background.js:944-959` | 中 | 小 |
| 10 | 参照元を開くときの一時アンカーを `#provisionview` 直下に追加するため、条文キャッシュの全件無効化処理が連鎖する | `content.js:5677-5686`、`content-controller.js:21-22` | 中 | 小 |

付随して、効率以外の **不具合** も見つかった（§9）。特に `popup.js` で folderCollapsed を読み込んでいない件は、1行で直せる。

---

## 3. Service Worker・キャッシュ層（background.js ／ shared キャッシュ）

### 3-1【高・確実】フィルタなしの webNavigation リスナーで、ブラウザ全体の操作により SW が起動する
- **場所**：`shared/normal-cache-fallback-background.js:109, 114, 117, 118`
  ```js
  chrome.webNavigation?.onBeforeNavigate.addListener(details => { if(details.frameId!==0 || !view(details.url))return; ... });
  chrome.webNavigation?.onCommitted.addListener(details => { ... pathname==='/concentration' ... });
  chrome.webNavigation?.onErrorOccurred.addListener(details => { if(view(details.url)) ... });
  chrome.tabs.onRemoved?.addListener(tabId => { chrome.storage.session.remove(key(tabId)) ... });
  ```
- **何が無駄か**：MV3 では、イベントフィルタのないリスナーがあると、そのイベントが起きるたびに SW が起動する。対象は e-Gov 以外の全サイトの遷移と、iframe（広告など）の onCommitted に及ぶ。onRemoved は、どのタブを閉じても発火する。
- **起動1回あたりのコスト**：
  - importScripts で約170KB のスクリプトを解析する（egov-shared.js 77KB、background.js 49KB など）。
  - 3-2 の書き込みを実行する。
  - onRemoved では毎回 `storage.session.remove` を実行する。
- **修正案**：
  - `addListener(cb, { url: [{ hostEquals: 'laws.e-gov.go.jp' }] })` を付ける。onCommitted は `pathEquals: '/concentration'` まで絞る。
  - onRemoved には filter が使えない。追跡中の tabId だけを session に記録し、該当する場合だけ remove する。どうしても SW の起動を減らしたい場合は、onRemoved の代わりに、次回 remember するときに古いキーを掃除する方式にする。

### 3-2【中・確実】SW が起動するたびに書き込み処理が走る
- **場所**：
  - `background.js:46-48`：旧 Lite キャッシュ3つを `caches.delete` している。
  - `background.js:73-81`：Drive 同期を無効にするため、`chrome.storage.local.set` で3キーを書き込んでいる。この書き込みは全コンテキストの onChanged を起動する。
  - `egov-shared.js:1549-1551`：Lite を保存するたびに、同じ delete を繰り返している。
- **修正案**：`chrome.runtime.onInstalled`（install／update）で1回だけ実行する。または、移行済みフラグを確認してから実行する。

### 3-3【高・確実】キャッシュ読み取りまで全体ロック内で直列化される（既知の一部が未解消）
- **場所**：
  - `egov-shared.js:26-45`：`withLawCache` は、すべての操作を `lawCacheWrites` のチェーンと `navigator.locks.request('egov-law-cache')` に通す。各回で `storage.local.get(epoch)` も読む。
  - `normal-response-cache-background.js:68-88`：GET（本文の text() 読み出しと最大8MBの SHA-256 検証）もロックの中で実行する。
  - `egov-shared.js:1502-1520`：Lite の readCachedLiteLaw も同じ構造。
- **影響**：
  - e-Gov の通常表示では、表示1回で Revision／Toc／Text／LawData／本文 html を並列に要求する。それぞれの GET が1件ずつ順番待ちになり、直前に PUT（trim を含む）があればその完了も待つ。
  - `normal-response-cache-page.js:33` には 1.5 秒のタイムアウトがある。これを超えると、ヒットするはずの通信がネットワークへ回る。
- **修正案**：
  - `cache.match`、本文の読み出し、ハッシュ検証はロックの外で行う。または `navigator.locks.request(name, {mode:'shared'})` を使う。
  - 破損時の delete、touch、binding の書き直しだけを、短い排他区間にする。
  - epoch はメモリに保持し、onChanged で更新する（3-9 も参照）。

### 3-4【高・確実（既知の残り）】SW 再起動後の最初の保存で、全エントリを直列に再照会する
- **場所**：`egov-shared.js:115-141`（`trimLawCaches`）、`46-55`（epoch）
- **何が無駄か**：
  - 索引はメモリにしかない。SW はアイドル約30秒で破棄されるため、再起動後の最初の保存で再構築が起きる。3-1 によって再起動の頻度は増えている。
  - 再構築では、通常・Lite 両キャッシュの全キーについて、`cache.match` とアクセス記録の `match` を直列に計 2N 回 await する。
  - `beginLawCacheMutation` は書き込みのたびにグローバルな epoch を更新する。そのため、SW の通常キャッシュ保存1回で、viewer 側の索引も全て破棄される。逆方向も同じ。
  - これがロック内で走るので、3-3 の待ち時間を直接引き延ばす。
- **修正案**：
  - (a) 再構築時の match を `Promise.all` にし、32件程度ずつ並列で処理する。
  - (b) bytes／saved／accessed の小さな索引を1エントリとして永続化し、再起動後はそれを1回読むだけにする。
  - (c) 合計バイト数を保持し、容量に十分な余裕があるときは keys の列挙そのものを省く。
  - (d) epoch をキャッシュ名ごとに分ける。

### 3-5【中・確実】本文（最大8MB）の受け渡しとエンコードが重複している
- **場所**：
  - `normal-response-cache-page.js:97-100`：PUT のたびに全文を `postMessage` する。JSON 応答は `JSON.stringify(xhr.response)` で文字列化し直す。
  - `normal-response-cache-bridge.js:315-316`：さらに `runtime.sendMessage` で SW に転送する。
  - `normal-response-cache-background.js:96`：`result.success` を確認するためだけに、全文を `JSON.parse` している。
  - 同 `:100`：`TextEncoder().encode(...).length` でエンコードした後、`:105` の `digest()` 内でもう一度エンコードしている。
  - 同 `:102`：`frequency === 'always'`（キャッシュを使わない設定）の判定が、全文の解析とエンコードより後にある。
- **修正案**：
  - 'always' の判定を先頭に移す。bridge 側でも設定を保持し、PUT 自体を送らないようにする。
  - 一度エンコードした Uint8Array を、バイト数、`crypto.subtle.digest`、`new Response(bytes)` で使い回す。
  - success の確認は、必要な安全性の水準を確認したうえで、軽い検査に置き換えることを検討する。

### 3-6【中・確実】Lite の prefetch 応答で、遷移していくページに XML 全文を返している
- **場所**：
  - `content.js:2610` は prefetch を送った直後に `location.assign` する。
  - `background.js:1081-1084` は、prefetch でも load と同じく `sendResponse({ ok: true, ...result })` を返す。
- **何が無駄か**：数MBの XML を、破棄されるページに向けてシリアライズしている。
- **修正案**：prefetch のときは `sendResponse({ ok: true })` だけを返す。

### 3-7【中・可能性あり】Lite でキャッシュにある法令も、SW を経由して受け取っている
- **場所**：`viewer.js:1760-1764` → `background.js:834-845` → `readCachedLiteLaw`
- **何が無駄か**：SW の起動、Cache Storage の読み出し、SHA-256、`JSON.parse` を経た後、XML 全文をメッセージでコピーしている。viewer.html は拡張機能のオリジンにあるので、`caches` を直接読める。viewer 自身も `readCachedLiteLaw` を持っている（1644行で使用）。
- **修正案**：force でない場合は、viewer でまず直接読み、外れたときだけ SW に依頼する。

### 3-8【中・確実】逆リンク API の準備要求が、設定上不要な場合も送られる
- **場所**：`normal-response-cache-bridge.js:250`、`viewer.js:1788`、`inyo-api-background.js:103-127`
- **何が無駄か**：本文を取得するたびに `egov-prepare-law-references` を送り、最大3回の POST（Revision／Toc／InyoLaw）を発行する。結果の `externalLawSources` は外部法令の引用元なので、`reverseReferenceScope === 'internal'` の利用者や、逆リンクを OFF にしている利用者には使われない。
- **修正案**：送信する前に、scope と機能の ON／OFF を確認する。

### 3-9【中・可能性あり】更新チェックで、取得済みの改正履歴を再取得している
- **場所**：`law-update-check-background.js:7-32`、`normal-response-cache-bridge.js:132`、`viewer.js:1702`
- **何が無駄か**：
  - 結果を保持していないので、同じ法令を開き直すたびに `no-store` で再取得する。
  - 本文をネットワークから取得したばかりの場合（fromCache が false）でも、同じ改正履歴の POST、または `law_revisions` の取得をもう一度行っている。
- **修正案**：
  - fromCache が false なら、手元の改正履歴で判定し、更新チェックを省く。
  - SW 側では `${mode}:${lawId}` ごとに 5〜10 分程度の TTL を設け、storage.session に保持する。

### 3-10【低〜中・確実】binding が異なるだけで本文全体を書き直す
- **場所**：`normal-response-cache-background.js:81-86`
- **何が無駄か**：`x-normal-view`（ページの URL）が保存時と異なると、最大8MBの本文を put し直す。epoch も更新されるので、3-4 の索引も無効になる。
- **修正案**：binding は、アクセス記録用のメタデータエントリに分けて保存する。

### 3-11【低・確実】設定値を処理のたびに storage から読み直している
- **場所**：
  - `normal-response-cache-background.js:12, 59`
  - `egov-shared.js:31, 1488`
  - `inyo-api-background.js:149`
  - `definition-cache-background.js:20`
- **影響**：法令を1回表示するだけで、storage への IPC が十数回発生する。
- **修正案**：SW 内に設定のメモリキャッシュを置き、`storage.onChanged` で更新する共通の getter にまとめる。

### 3-12【低・確実】epoch を storage.local に書くため、全タブに onChanged が届く
- **場所**：`egov-shared.js:46-55`
- **修正案**：書き手は SW と拡張ページだけなので、epoch は `chrome.storage.session` に置く。session は既定で content script から見えないので、e-Gov タブには通知が届かなくなる。

### 3-13【低・確実】拡張機能や e-Gov を更新すると、通常キャッシュが到達不能なまま残る
- **場所**：`normal-response-cache-background.js:62-63`。キーの identity に拡張機能のバージョンと e-Gov の build が含まれる。
- **影響**：更新すると既存のエントリはすべて当たらなくなる。それでも LRU で消えるまで容量を占め、3-4 の全件走査の対象にもなり続ける。
- **修正案**：onInstalled（update）で通常キャッシュを clear する。または、キャッシュ名にバージョンを入れて、古い名前のキャッシュを削除する。

### 3-14【低・確実】同梱の逆リンク JSON（1.1MB、整形済み）を、SW 起動のたびに全体解析する
- **場所**：`shared/local-references-background.js:9-14`
- **修正案**：
  - インデントを外す（約27%減の見込み）。
  - 法令ごとにファイルを分ける（index にある146法令、平均約7.5KB）。

### 3-15【低・確実（既知）】未使用コード
- Google Drive 同期：`background.js:53-808, 962-1015`、約750行。importScripts ではなく本体にあるため、SW 起動のたびに解析される。
- 旧インポート経路：`background.js:876-943`。`REVERSE_REFERENCE_SOURCE = 'api'` が固定値なので実行されない。

---

## 4. 通常表示（content.js ／ content-controller.js）

### 4-1【中〜高・確実】ハイライト用 MutationObserver が、絞り込みなしで毎回レイアウトを照会し、全件を再検証する
- **場所**：`content.js:1146-1174`、`1021-1032`（`canRestoreTextHighlights`）、`1128-1144`
- **何が無駄か**：
  - コールバックの先頭で `canRestoreTextHighlights()` を呼ぶ。中身は querySelector 4回と `getClientRects()` で、DOM を変更した直後なので強制レイアウトになり得る。`records.size` の確認はその後にあるため、**ハイライトが0件の法令でも毎回実行される**。
  - 1件以上あると、80ms 静止した後、全レンジを `textHighlightRangeMatchesRecord` で再照合する（4-5 の TreeWalker 走査を含む）。
  - **引き金は拡張機能自身の DOM 変更**。具体的には、スクロール中のブックマーク余白ボタン（IntersectionObserver）、参照リンクの付与、定義用語の span、かっこ消しの span。スクロールが止まるたびに全件の再検証が走る。
- **修正案**：
  - 先頭で `!textHighlightRecords.size && !textHighlightPopup` なら return する。
  - 追加・削除されたノードがすべて `egov-ext-` 系の要素であるレコードは無視する。
  - `canRestoreTextHighlights` の結果は、change／popstate のときに更新してキャッシュする。
  - 再照合は、変更された部分木に含まれるレンジだけに絞る。

### 4-2【中・確実】未復元のハイライトがあると、全件の復元処理が最低4回走る（通常表示と Lite の両方）
- **場所**：`content.js:1034-1116`、`shared/text-highlights.js:575-612`
- **何が無駄か**：
  - 550ms 間隔で restore を3回実行し、通知を描画するときにもう1回全件を照合する。
  - 1回ごとに、アンカー索引を作り直す（`collectProvisionLinkTargets`：部分一致セレクタ6本で文書全体を走査）。さらに引用からの復元をやり直す（1文字ごとにオブジェクトを作る。5-5）。
  - `content.js:1098` では、`canRestoreTextHighlights()` をレコードごとに呼んでいる。
- **修正案**：
  - DOM の世代カウンタを導入する（`observeArticleChanges` の invalidate で加算する）。世代が変わっていなければ、アンカー索引の再構築と復元済み範囲の再照合を省く。
  - 再試行では、未復元のものだけを対象にする。
  - 通知の描画では、直前の未復元一覧を再利用する。

### 4-3【中・確実】かっこ消しの Observer が自分の置換に反応し、同じ文を何度も処理する
- **場所**：`content.js:2243-2272`
- **何が無駄か**：
  - `processSentenceElement` が `replaceChild` で挿入したテキストノードが、自分の Observer に届く。そのたびに同じ文を丸ごと再走査する。かっこが3組ある文なら、約4回になる。
  - 同じコールバックの中でも、同じ文を重複して処理する。
  - 初回の全文処理（`muteFullWidthParenthesesInBody()`）は同期的に行われる。
- **修正案**：
  - 対象の文を Set に集め、最後に1回ずつ処理する。
  - 自分で変更した後は `observer.takeRecords()` で記録を捨てる。
  - 初回の処理は idle／rAF に分割し、可視範囲を優先する。

### 4-4【中・確実】参照元を開くときの一時アンカーで、条文キャッシュ全体の無効化処理が連鎖する
- **場所**：`content.js:5677-5686`（`provisionRoot.appendChild(anchor)`）、`content-controller.js:21-22`（`mutation.target.id === 'provisionview'` なら無効化する）
- **何が無駄か**：アンカーの追加と、1.5秒後の削除のそれぞれで次の処理が走る。条文の構造は何も変わっていない。
  - `invalidateArticleCache()` → 全条の `offsetParent` 読み取り
  - `renderArticleBookmarkGutters()` → 全条項の再収集
  - ハイライトの再復元と定義ツールチップの再適用の予約
- **修正案**：
  - アンカーは `#provisionview` の外に置く。
  - e-Gov 側の処理がアンカーの位置を前提にしている場合は、`shouldInvalidateArticleCache` で `egov-ext-reference-source-proxy` を無視する。

### 4-5【低〜中・確実】getTextRangeText／getTextRangeClientRects が、共通祖先の下を範囲外まで全走査する
- **場所**：`shared/egov-shared.js:1303-1359`
- **何が無駄か**：条をまたぐ範囲では、共通祖先が章や `#provisionview` になる。新しいフラットな DOM では特にそうなりやすい。その結果、数千〜数万のテキストノードを集め、ノードごとに `closest(除外セレクタ)` と `intersectsNode` を実行する。4-1 と 4-2 の照合のたびに発生する。
- **修正案**：
  - `walker.currentNode = startContainer` から始め、endContainer を越えたら止める。
  - 除外判定の結果は、親要素をキーにした WeakMap にキャッシュする。

### 4-6【中・可能性あり】逆参照の索引にないキーについて、最大9回の全文書属性スキャンを行い、結果を記憶しない
- **場所**：`content.js:5423-5525`（`findReferenceTargetElement`）
- **修正案**：
  - 索引は `[id*="-At_"]` の全要素から作っているので、索引にないキーは null を返して終える。
  - 代替の探索を残す場合は、否定結果を Map にキャッシュする。

### 4-7【中・確実】定義抽出で、一致するたびに定義本文を作り直している
- **場所**：`content.js:4345-4365, 4388-4436`
- **何が無駄か**：一致ごとに `getDefinitionTargetText` を呼ぶ。この関数は毎回新しいオブジェクトを作るため、`bodyText` のキャッシュが効かない。中身は cloneNode によるルビ除去と querySelectorAll の繰り返しで、条全体を組み立てることもある。採用されない一致でも計算している。
- **修正案**：
  - 本文を `WeakMap<Element,string>` に記憶する。
  - 置き換えが起き得る場合だけ本文を作る。
  - `buildProvisionBlockLines`（4076-4124）では子ブロックを二重に探索しているので、結果を使い回す。

### 4-8【中・確実】お気に入り登録済みの法令では、スクロールが 0.4 秒止まるたびに favorites 配列全体を書き込む
- **場所**：`content.js:6197-6232`
- **何が無駄か**：scrollTop が変わると毎回 `persistLocal({favorites: [...]})` を実行する。そのたびに、全 e-Gov タブとポップアップで onChanged が発火し、置き換えとバッジの確認が走る。
- **修正案**：
  - 読書位置は別キー（例：`favoriteScrollPositions[lawId]`）に分ける。
  - 書き込むのは `lastArticleKey` が変わったときだけにするか、`pagehide`／`visibilitychange` のときを主にする。

### 4-9【低〜中・確実】現在位置の特定が、全要素への getBoundingClientRect の線形走査になっている
- **場所**：
  - `content.js:2725-2742`（`getArticleAtViewportRatio`。ジャンプ時の復帰ガイド、Space キーでのブックマークなど）
  - `content.js:4851-4865`（a キーの条文リンクコピー）
  - `content.js:7042-7052`（ページ内検索の「現在位置から」。ヒットが数万件になることもある）
- **補足**：同じファイルの `navigateArticle` と `getCurrentFavoriteLocation` は二分探索になっていて、実装が揃っていない。
- **修正案**：二分探索の共通関数にまとめる。`getScrollContainer()`（5954）は祖先ごとに getComputedStyle を呼ぶので、結果をキャッシュする。

### 4-10【中・確実】条番号が見つからないときの代替探索で、全要素の textContent を作る
- **場所**：`content.js:5217-5225`
- **何が無駄か**：子要素が3つ以下の外側の div でも `textContent` で全文を連結し、長さの判定はその後に行う。打ち間違えや削除済みの条を入力するたびに通る。
- **修正案**：見出しのクラス（`.articletitle`、`._div_ArticleTitle` など）か、`getAllArticles()` の見出しだけを照合する。

### 4-11【中〜低・確実】a キー（条文リンクコピー）を押すたびに、全条項を再収集する
- **場所**：`content.js:4819-4845`
- **修正案**：
  - 項目の一覧を、`articleBookmarkProvisionItemsCache` と同じく、無効化と連動させてキャッシュする（4-4 を直すことが前提）。
  - lawId と URL の前半は、ループの外で1回だけ計算する。

### 4-12【中・確実】ハイライト一覧で1行削除するたびに、全件の再検証とダイアログ全体の再生成が起きる
- **場所**：`content.js:3380-3432, 3580-3584`
- **修正案**：削除した行の DOM だけを取り除く。refresh のときは restoreTextHighlights を省く。

### 4-13【低・確実】その他
- **onChanged での自己比較**：自分が保存したハイライトの onChanged でも、全件を正規化し、`JSON.stringify` の署名を 2N 回計算している（`content.js:252-310`）。直前に書き込んだ内容の要約を持っておき、一致すれば省く。
- **定義用語の解除（`unwrapDefinitionTerms`）**：span 1つごとに親の `normalize()` を呼んでいる（`content.js:4458-4466`。viewer.js:1448-1456 も同じ）。親を Set に集め、最後に1回ずつ呼ぶ。
- **見出し固定用の Observer**：body 全体を監視し、拡張機能自身の変更にも、大文字小文字を区別しない属性セレクタ10本を毎回適用している（`content.js:6014-6025`）。監視対象を `#provisionview` に絞り、`egov-ext-` の要素は先に除外する。
- **読み込み中の Observer**：同時に5〜7本が subtree を監視している（6123、6281、2748、7730、7743、7771、2644）。`waitForArticles()` の Promise を共有する形にまとめる。
- **番号表記の切り替え（c キー）**：テキストノードごとに RegExp を3〜4個生成している（`content.js:7409-7530`）。定数にする。
- **wheel・mousemove**：シールドが wheel と mousemove のたびに強制レイアウトを起こす（`content.js:6617-6629, 6574-6577`）。
- **mutedParenGroupElements**：切り離された古い span を保持し続ける（`content.js:132, 2114-2118`）。再描画を検出したときに掃除する。
- **起動時の storage.local.get**：3回に分かれている（`content.js:240-251, 7781, 7792`）。1回にまとめる。
- **inyo-dialog-bridge.js**：ダイアログを開くたびに、Vue の vnode ツリーをルートから探索している（10-30行）。見つけたコンポーネントを保持して再利用する。
- **ページ内検索**：`new Highlight(...ranges)` の引数展開は、ヒットが極端に多いと引数の数の上限に達するおそれがある。`add` を繰り返す形にする。

---

## 5. 共通ライブラリ（shared/egov-shared.js ／ text-highlights.js ／ definition-cache*.js）

### 5-1【中〜高・確実】定義キャッシュの open() が、毎ページで本文全体を2回シリアライズし、SHA-256 も計算する
- **場所**：`shared/definition-cache.js:87-101`
  ```js
  const markup = root.innerHTML;
  let signature = await digest(markup);
  ...
  if (root.innerHTML !== markup) { signature = await digest(root.innerHTML); record = null; }
  ```
- **何が無駄か**：
  - 定義ツールチップは既定で ON なので、通常表示の全法令ページで実行される。民法・会社法では数MBの HTML を2回文字列化し、エンコードと SHA-256 も行う。
  - キャッシュが当たったときも、apply() で条ごとに `digest(part.innerHTML)` を計算するので、全体でもう1周シリアライズする。
  - 社内計測（`2026-11-21-definition-cache-implemented-company.json`、会社法）では、ヒット時の中央値が 80.5ms、従来の処理が 114.6ms で、短縮は約30%にとどまる。このオーバーヘッドが原因と推測している（可能性あり）。
- **修正案**：
  - 本文が同じであることは、generation（downloadedAt／normalRevision／revisionId）で保証されている。ルート全体の signature は廃止するか、軽い方式（textContent の長さ＋FNV など）に置き換える。
  - 2回目の innerHTML 比較は、await の間だけ MutationObserver で変更の有無を記録する方式に置き換える。

### 5-2【中・確実】定義キャッシュの書き込み総量が O(N²) になり、キャッシュも無制限に増える
- **場所**：`shared/definition-cache.js:102-126`、`definition-cache-background.js:30-58`
- **何が無駄か**：
  - 条の処理はスクロールに合わせて少しずつ進む。150ms のデバウンスが切れるたびに、それまでの全条分の plan と definitions を送り、上書きする。
  - `egov-definitions-v1` は trimLawCaches の対象外で、容量の計算にも含まれない。
  - get() は、世代が違うときや期限切れのときに null を返すだけで、エントリを削除しない。そのため、view ごとに最大8MBのエントリが残り続ける。
- **修正案**：
  - 部分ごとに別のキーで保存する（`slot#part`）か、差分だけを送る。
  - get() で不一致を見つけたら削除する。
  - trim のときに定義スロットも削除するか、容量の計算に含める。

### 5-3【中・確実】Lite の初回表示がキャッシュ保存の完了を待ち、保存時のエンコードも3回になっている
- **場所**：`viewer.js:1655-1657`、`background.js:865-867`、`egov-shared.js:1530-1553`
- **何が無駄か**：XML 全文を `JSON.stringify` で包み、UTF-8 エンコードを3回行い（バイト数、Response、digest）、SHA-256 を計算し、trim（3-4）と put を行う。表示はこれらがすべて終わるまで待つ。8MB を超えて保存しない場合でも、trim の全件走査は行う。
- **修正案**：
  - 保存は `void cacheLiteLawXml(...).catch(() => {})` として、表示の後に回す。
  - エンコードは1回にする。
  - 保存しない場合は trim を省く。
  - 可能であれば、XML は本文として保存し、メタデータはヘッダーに入れて、JSON で包むのをやめる。

### 5-4【中・確実】Lite のハイライトは、DOM が変わるたびに全件を復元し直す
- **場所**：`shared/text-highlights.js:1473-1478`
  ```js
  new MutationObserver(() => { hitTestCache = null; if (popup) scheduleTargetOutline(); if (enabled && records.size) scheduleRestore(100); });
  ```
- **何が無駄か**：通常表示では、まず無効になった範囲だけを捨て、捨てたものがあるときだけ restore する（`discardInvalidTextHighlightRanges`）。Lite にはこの軽い経路がない。そのため、定義用語のマーク（条ごとに idle で実行）が入るたびに、全件のソート、再照合、`buildAnchorIndex` が走る。
- **修正案**：通常表示と同じ二段構えにする（§8 の共通化も参照）。

### 5-5【中〜低・確実】範囲を復元するときに、アンカーの全文を1文字ずつオブジェクトにしている
- **場所**：`egov-shared.js:1273-1301, 1379-1422`
- **何が無駄か**：必要なのは開始と終了の2つのオフセットだけなのに、記録1件ごとに `{node, offset}` の配列を作り直している。正規化したビュー（`views`）も、呼び出しのたびに捨てられる。
- **修正案**：
  - 非空白文字を数えながら走査し、目的の位置に達したら止める。
  - restore 1回の中では、アンカーをキーにした WeakMap でビューを共有する。

### 5-6【低】その他
- **定義抽出**（`egov-shared.js:1104-1127`）：一致するたびに `new RegExp(pattern.source, 'g')` を2本作り、条の先頭からの slice と置換を繰り返している。正規表現はモジュールの初期化時に作り、走査範囲は直前の文末から一定の長さに限定する。
- **`getLawReferencesData`**（`egov-shared.js:1601-1607`）：100ms 間隔で最大15秒ポーリングしている。登録されたときに Promise かイベントで通知する方式にする。
- **参照元ポップアップ**（`egov-app.js:376-450`）：ボタンごとにリスナーを付けている。リストに委譲した1つのリスナーにする。

---

## 6. Lite ビューア（viewer.js ／ viewer.css）

### 6-1【高・可能性あり】法令全体を1つの同期タスクで描画している
- **場所**：`viewer.js:1553-1584`（`renderLaw`）
- **何が無駄か**：次の処理が1つのタスクで途切れずに走り、その間は最初の描画が出ない。
  - DOMParser による解析
  - 全条文の HTML 文字列の生成（会社法では十MB級になり得る）
  - innerHTML への代入
  - sticky 見出しの位置計算（6-3）
  - 「前条」「次条」のリンク化（6-5）
  - 索引の作成
  - ブックマーク用ボタンの生成（6-2）

  `content-visibility: auto` は適用済みだが、軽くなるのはレイアウトだけで、パースと DOM 構築の時間は減らない。
- **修正案**：
  - まず各段階を `performance.now()` で計測する。
  - 最上位の構造ごとに分割し、冒頭を先に描画する。残りは idle のときに `insertAdjacentHTML('beforeend')` で追加する。
  - 索引、リンク化、ボタン生成は描画後に回し、`jumpToInitialHash` はそれを待つ。

### 6-2【高・確実】ブックマーク用ボタンを、全条・項・号に読み込み時点で生成している
- **場所**：`viewer.js:3900-3919`、`3870-3884`、`3693-3753`
- **何が無駄か**：ブックマークが0件でも、数千〜1万個のボタンを作る。ボタンごとに aria-label と title を設定し、前段では全項目のキーと URL を生成する。実際に見えるのは、ホバーしたときかブックマーク済みの箇所だけ。
- **修正案**：
  - 実際のボタンは、ブックマーク済みの項目にだけ作る。
  - 未登録の項目には、`mouseover`／`focusin` の委譲で浮動ボタンを1個だけ移動させる。または、条単位の IntersectionObserver で遅延生成する。
  - 通常表示はすでに IntersectionObserver で遅延生成しているので、それに合わせる形になる。

### 6-3【最重要・実測で確認】sticky 見出しの計算が、Lite の描画時間の大半を占める
- **場所**：`viewer.js:1524-1551`（特に 1539、1546）、`3124-3125`（resize）、`4909`（ResizeObserver）
  ```js
  const directHeadingSelector = `:scope > ${headingSelectors.join(', :scope > ')}`;
  ...
  while (ancestor && contentEl.contains(ancestor)) {
    const ancestorHeading = ancestor.querySelector(directHeadingSelector);
  ```
- **実測（§12）**：民法では描画全体の同期処理 2.7〜3.1 秒のうち 2.1〜2.4 秒、会社法では 6.7 秒のうち 5.8 秒を、この関数だけで使っていた。この関数はウィンドウのリサイズのたびにも実行され、民法で毎回約 2.2 秒止まる。
- **原因（静的解析時の見立てを訂正）**：当初はレイアウトの読み書きが交互になることが原因と見ていたが、実測するとレイアウトはほぼ無関係だった。高さの読み取りを先にまとめても 2.2 秒のままだった。
  - 本当の原因は、`ancestor.querySelector(':scope > …')` にある。このセレクタは直下の子要素だけを返すが、探索は子要素に限られず、ancestor の部分木全体に及ぶ。
  - 見出し 259 個のそれぞれについて、祖先を1段ずつ上りながら、そのたびに章・編規模の部分木を全走査している。
  - さらに `contentEl.contains()` も各段で呼んでいる。
- **検証**：同じ判定を、直下の子要素（`ancestor.children`）を見る形に書き換えて比べた。結果は同一（408件）で、所要時間は 3256ms → 31ms、約100倍速くなった。
- **修正案**：
  - 祖先見出しの探索は `ancestor.children` の走査（または `Element.matches` による判定）に置き換える。
  - 通常表示の `content.js:5964-`（`setupStickySectionHeadings`）は、すでに「`titleBySection` の Map で祖先見出しを求め、高さを一括で読んでから書く」方式になっていて速い。Lite もこの方式に揃えるのが最も確実。
  - resize と ResizeObserver の呼び出しは、rAF 1回にまとめる。

### 6-4【中・確実】外部法令の参照1件ごとに、約120個の RegExp を生成している
- **場所**：`viewer.js:676-689`（`resolveLocalRuleReferenceLawId`）
  ```js
  for (const [title, targetRuleId] of LOCAL_RULE_REFERENCE_RULES) {
    const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`${escapedTitle}(?:（[^）]*）)?$`).test(prefix)) return targetRuleId;
  }
  ```
- **何が無駄か**：「…法第○条」の形の参照すべてで、全タイトル（裁判所規則105件と法令16件）について、エスケープと RegExp の生成を行う。これはローカル規則以外の、全ての Lite 表示が対象になる。
- **修正案**：
  - prefix の末尾から括弧書きを1回だけ取り除き、`endsWith(title)` で判定する。
  - 少なくとも、正規表現はモジュールの初期化時に1回だけ作る。

### 6-5【中・確実】「前条」「次条」のリンク化で、描画後の DOM 全体をもう一度走査している
- **場所**：`viewer.js:859-921`
- **修正案**：XML の兄弟関係から前後の番号は分かるので、文字列を生成する段階で `<a>` を出力する。

### 6-6【中・確実】かっこ表示の切り替え（g キー）で、全文を一度に span に分割し、全 span に transition を付けている
- **場所**：`viewer.js:4590-4686`、`viewer.css:1068-1071`
- **修正案**：
  - 見えている条から順に遅延処理する。
  - transition を外す。
  - CSS Custom Highlight API で色を付ける方式も検討する。

### 6-7【低】その他
- **getNodeText（584-589）**：毎回 `cloneNode(true)` を作っている。ルビがないときは textContent をそのまま返す。
- **現在位置の線形走査**：3236-3252（スクロールが止まるたびに実行）、3755-3762、4006-4018 で線形に走査している。同じファイル内にある二分探索の `getArticleAtViewportRatio` に揃える。
- **ブックマーク関連の線形探索**（4730、4057、3889）：項目一覧を作るときに `targetKey → item` の Map を作る。
- **storage の重複読み出し**：設定と favorites を何度も読んでいる（1665、3064、起動時の favorites 3回）。お気に入りを解除した後も、スクロールのリスナーが storage を読み続ける。
- **定義用語の付与（1394-1421）**：idle 1回につき1条しか処理しない。`timeRemaining()` が残っている間は続けて処理する。
- **`.viewer-header` の backdrop-filter**（viewer.css:33-45）：背景が96%不透明なので、効果はほぼないのに合成のコストがかかる。外す。
- **court-rule-catalog.js（105KB）**：全ての viewer で読み込んでいる。軽量な索引に分ける（7-4 と共通）。

---

## 7. ポップアップ・オプション・配布物

### 7-1【中・確実】Ctrl+Shift+E で開くたびに SW を経由する
- **場所**：`manifest.json` の commands（`_execute_action` にキーが割り当てられておらず、Ctrl+Shift+E は `open_search_popup` になっている）、`background.js:944-959`
- **何が無駄か**：SW の起動（約170KB の解析）と、`storage.session.set` の待ちを経てからポップアップを開く。検索モードでは mode が空なので、書き込みは不要。
- **修正案**：
  - Ctrl+Shift+E は `_execute_action` の `suggested_key` に移す。こうすると Chrome がポップアップを直接開く。
  - 当面の対策としては、mode が空なら set を省く。
  - 注意：移すと、利用者が変更済みのショートカット割り当ては引き継がれない。

### 7-2【中・確実】ポップアップの初期化で、storage を順番に読み、二重にも読んでいる
- **場所**：`popup.js:124-129`（`liteModeDefault` を単独で読む）、`371-390`（`loadHistories` の後に session.get）
- **影響**：Ctrl+Shift+F／H で開くと、まず検索画面が一瞬描画され、その後お気に入り／履歴に切り替わる。
- **修正案**：
  - `Promise.all` で並列に読む。
  - または、background で `action.setPopup({popup: 'popup.html?mode=favorites'})` を設定し、ポップアップは同期的に判定する。

### 7-3【中・確実】配布 ZIP に、実行時に使わないファイルが約1.5MB以上入っている
- **確認対象**：`release/egov-extension-v2.7.2` の実際の中身と照合した。
- **入っている不要なファイル**：
  - `docs/images` の10ファイルのうち、`user-manual.html` が参照するのは2ファイルだけ。残り8ファイル（約1.0MB）は使われていない。
  - `user-manual.html`（1.4MB）には base64 の PNG が8枚埋め込まれている（同じ画像と重複していると推定）。
  - `icons/icon-source.png`（209KB）と `icons/egeアイコン.png`（41KB）は、どこからも参照されていない。
  - `data/court-rules/catalog.json`（105KB）は `shared/court-rule-catalog.js` と同じ内容で、実行時には使われていない。
  - `docs/*.md` は開発者向けの資料。
- **修正案**：`tools/package-extension.ps1` で除外する。マニュアルは base64 をやめ、画像ファイルを参照する形にする。
- **問題なしと確認したもの**：build-report.json（5.6MB）、law-names.json、tests、tmp、docs/research は除外済み。

### 7-4【低〜中・可能性あり】ポップアップが、最初の描画の前に約200KBのスクリプトを同期で読み込む
- **場所**：`popup.html:57-60`（egov-shared 77KB、egov-app 21KB、court-rule-catalog 105KB）
- **修正案**：
  - ポップアップに必要な6項目（id、title、lawNum、lawType、slug、aliases）だけの索引を、インデントなしの形式でビルド時に生成する。
  - または `defer` で読み込むか、最初の検索時に読み込む。

### 7-5【低・確実】その他
- **ポップアップの二重描画**：自分で保存した変更も onChanged で受け取り、お気に入り画面を二重に描画している（`popup.js:130-137`）。
- **検索結果のキャッシュ**：検索履歴から再検索するたびに API に問い合わせている（`popup.js:806-810`）。session に短期間キャッシュする。
- **逆リンク JSON の読み込み**：オプション画面での読み込みにサイズの上限がない（`options.js:748-760`。全法令版は約96MBで、メインスレッドでの JSON.parse になる）。既知の旧経路の整理と合わせて判断する。
- **ハイライトの書き出し・読み込み**：`storage.local.get(null)` で全件を読んでいる（`options.js:636, 695`）。`getKeys()` で絞る。
- **裁判所規則 XML（6.7MB）**：整形済みで、空白が約22%を占める。インデントなしで生成すれば、空白のテキストノードも減る。
- **bridge の MutationObserver**：document 全体の属性変更を監視している（`normal-response-cache-bridge.js:277-292`、既知の残り）。`#titlebar` が見つかったら、その要素だけを監視する方式に切り替える。
- **content.css**：重いセレクタはない。大量の見出しに付いた `position: sticky` と幅100vw の `::before` が気になる程度（可能性あり）。
- **全ページへの content script 注入**：e-Gov は SPA なので、現状の方式が妥当。

---

## 8. 構造的な重複（保守と効率の両方に関わる）

- **ハイライトの二重実装**：通常表示（`content.js` 約300-1400行）と Lite（`shared/text-highlights.js`）で、normalize／restore／通知／未復元一覧／削除／persist をほぼ二重に実装している。5-4 の Lite 側だけにある非効率は、この二重化から生まれた差分。復元・照合・通知を `text-highlights.js` にまとめ、content.js からはアンカー索引の差分だけを注入する形が望ましい。
- **現在位置を求める処理**：二分探索の実装と線形走査の実装が、両ファイルにそれぞれ混在している（4-9、6-7）。共通の関数にまとめる。
- **FAVORITES_MAX の二重定義**：`egov-app.js:13` と `transfer-data.js:5` に二重に定義されている。
- **既知**：ブックマークの正規化の重複、Drive 同期と旧インポート経路の残存（2026-11-02 の記載どおり）。

---

## 9. 確認中に見つかった不具合（効率以外）

| 内容 | 場所 | 確度 |
|---|---|---|
| `loadHistories` で get するキーに `'folderCollapsed'` が含まれていない。そのため、フォルダの折りたたみ状態がポップアップを開くたびに失われる | `popup.js:1671-1680` | 確実 |
| `getAllArticles()` が、条がまだない時点の空配列 `[]` をキャッシュする。`[]` は truthy なので、invalidate されるまで空のまま返り続ける | `content.js:6054-6061` | 確実（実害が出るかは呼び出しの順序次第） |
| ジャンプ履歴インジケーターの内側の 400ms タイマーを clear していない。フェード中に再表示すると、古いタイマーが表示中のインジケーターを消してしまう | `content.js:1985-1989` | 確実 |
| お気に入りを解除した後も、Lite のスクロール保存リスナーが残り、storage を読み続ける | `viewer.js:3304-3305` | 確実 |

---

## 10. 対応ロードマップ（案）

**第1段階：小さな変更で効果が大きいもの（各数行〜数十行）**
0. **最優先**：Lite の sticky 見出し計算を、通常表示と同じ方式（Map で祖先見出しを求め、高さを一括で読んでから書く）に直す（6-3。実測で Lite 描画の約8割）
1. webNavigation にフィルタを付け、onRemoved の処理を絞る（3-1）
2. 起動時の書き込みを onInstalled に移す（3-2）
3. prefetch の応答を `{ok:true}` だけにする。PUT の 'always' 判定を先頭に移す（3-6、3-5）
4. Lite のキャッシュ保存を表示の後に回す（5-3）
5. ハイライト Observer の早期 return と、`egov-ext-` 系の変更の除外（4-1）
6. 一時アンカーを `#provisionview` の外に置く（4-4）
7. `resolveLocalRuleReferenceLawId` の正規表現を定数化するか、endsWith に置き換える（6-4）
8. Ctrl+Shift+E を `_execute_action` に移す。ポップアップの初期化を並列にし、folderCollapsed も読む（7-1、7-2、§9）
9. 配布 ZIP から不要なファイルを除く（7-3）

**第2段階：中規模の変更（設計の確認とテストの追加が必要）**
- キャッシュロックの範囲を縮め、索引を永続化または並列で再構築する（3-3、3-4）
- 定義キャッシュの signature を見直し、部分ごとに保存し、掃除する（5-1、5-2）
- Lite のブックマークボタンを遅延生成し、sticky 見出しの計算を読み取りと書き込みに分ける（6-2、6-3）
- 現在位置を求める処理を、二分探索の共通関数にまとめる（4-9、6-7）
- 逆リンクの準備と更新チェックの重複をなくす（3-8、3-9）

**第3段階：大きな変更（計測してから判断する）**
- Lite の分割描画と、描画時の前後条リンク解決（6-1、6-5）
- ハイライト実装の共通化と、差分だけの再照合（§8、4-1、4-2、5-4）
- 同梱逆リンク JSON の分割（3-14）、Drive 同期と旧経路の削除（3-15）

**計測の推奨**：第2・第3段階に着手する前に、民法・会社法で次の時間を計測し、改善前の基準値として残しておく。
- Lite の `renderLaw` の各段階
- 通常表示で、ナビゲーション開始から本文表示までの時間（キャッシュに当たる場合と当たらない場合）
- SW が冷えている状態から Ctrl+Shift+E でポップアップが表示されるまでの時間

---

## 11. 留意事項（静的解析）

- 本書の内容はコードを静的に確認した結果であり、実測による裏付けはない。「可能性あり」の項目は、計測してから着手するかどうかを判断することを勧める。
- 既存のテスト（`tests/efficiency.test.cjs` など）が保護している次の挙動は、修正後も維持する必要がある。
  - キャッシュヒット時にダウンロードしないこと
  - LRU の書き込みを間引くこと
  - 検索の進行中要求を共有すること
- 3-3（ロックの範囲を縮める）と 3-4（索引の永続化）は、整合性の保証（epoch による他コンテキストへの通知、クラッシュ時の再構築）と表裏一体になっている。変更するときは、複数のコンテキストが同時に書き込むケースのテストを追加すること。

---

## 12. 実測結果（Claude in Chrome による動作検証、2026-11-22）

### 12-1 方法と制約
- **計測環境**：利用者の Chrome（拡張機能をインストール済み）で e-Gov の実ページを操作した。表示領域は約 766×1954 CSS px、devicePixelRatio は 1.25。
- **計測方法**：ページ上に `PerformanceObserver`（`longtask`、`long-animation-frame`）を置き、キー操作の前後で集計した。
- **拡張機能の処理だけを切り分けることはできない**：content script は隔離された環境で動くため、ページ側からは関数を直接計測できない。Long Animation Frame の script 帰属情報も空だった。通常表示の数値は「e-Gov の処理と拡張機能の処理の合計」である。
- **Lite は代替の環境で計測した**：Lite（`chrome-extension://…/viewer.html`）は、Claude in Chrome ではスクリーンショットも JS 実行もできない。そのため、ローカルの簡易サーバー（scratchpad の `lite_harness.py`）でリポジトリの `viewer.html` と `viewer.js` をそのまま配信し、chrome API だけをスタブにして計測した。
  - 実際の e-Gov API から取得した民法・会社法の XML を `renderLawXml()` に渡した。
  - `renderLaw` の各段階は、関数をラップして時間を測った。リポジトリのファイルは変更していない。
- **描画が間引かれていた**：計測中、Chrome のウィンドウは背面にあり、rAF が約1fpsに間引かれていた。そのため、フレームレートやスクロールの滑らかさは評価していない。Long Task（JS の連続実行時間）は影響を受けない。
- **同じ PC での数回の計測**：値は、他の端末との比較ではなく、修正前後の比較に使うこと。

### 12-2 Lite 表示：描画時間（renderLawXml の同期実行）

| 法令 | XML | 同期処理の合計 | うち sticky 見出し（6-3） | XML 解析 | 前条・次条リンク化 | 条索引 | ブックマークボタン（非同期） | 生成されたボタン数 | DOM 要素数 |
|---|---|---|---|---|---|---|---|---|---|
| 民法（1回目） | 1,151KB | 3,103ms | **2,436ms** | 84ms | 47ms | 25ms | 172ms | 2,605 | 22,109 |
| 民法（2回目） | 1,151KB | 2,704ms | **2,098ms** | 84ms | 43ms | 24ms | 157ms | 2,605 | 22,109 |
| 会社法 | 2,203KB | 6,711ms | **5,835ms** | 156ms | 85ms | 32ms | 304ms | 5,142 | 41,430 |

- **sticky 見出しの再計算**：描画後に `syncLawHeadingStickyOffsets()` だけを再実行すると、民法で 2,201ms と 2,184ms だった（見出し 259個）。リサイズのたびに、この時間だけ止まる。
- **原因の切り分け**：同じ判定を `ancestor.children` で行う版と比べた。`querySelector(':scope > …')` の版は 3,256ms、`children` の版は 31.3ms で、結果は同一（408件）だった。レイアウトの読み取り（`getBoundingClientRect`）は 0.1ms で、問題ではなかった。→ 6-3 を訂正済み。
- **6-2（ブックマークボタン）**：ブックマークが0件でも、民法で 2,605個、会社法で 5,142個のボタンが生成されることを確認した。生成時間は 150〜300ms（非同期）。
- **6-4（裁判所規則の参照判定）**：`resolveLocalRuleReferenceLawId` 1,000回で 405.7ms（1回あたり約0.4ms）。参照が数千件ある法令では、合計で数百msになる。
- **sticky を直したときの見込み**：民法は約3秒から1秒未満、会社法は約6.7秒から約1秒に縮む見込み（sticky 以外の段階の合計からの推定）。

### 12-3 通常表示：操作ごとの Long Task

| 操作 | 民法 | 会社法 | 対応する指摘 |
|---|---|---|---|
| ページの読み込み（キャッシュから読み込んだ場合） | ブロッキングのフレーム 609 / 261 / **1,335ms** | ブロッキング合計 **2,689ms**（最大 1,216ms、1,041ms） | e-Gov と拡張機能の合計。切り分けはできていない |
| g（かっこ消し）初回 | **872ms** ＋ 160ms（span 6,443個） | **2,634ms** ＋ 265 / 93 / 63 / 59ms（span 7,291個） | 4-3 |
| g（解除） | Long Task なし | — | — |
| c（番号表記の切り替え） | 178 ＋ 258ms | 436ms | 4-13 |
| c（元に戻す） | 210ms | 377 ＋ 453ms | 4-13 |
| a（条文リンクコピー）1回目 | 225ms | — | 4-11 |
| a（条文リンクコピー）2回目 | 82ms | — | 4-11 |
| 存在しない条（9999条）へのジャンプ | 109ms | — | 4-10 |
| ページ内検索「者」（2,933件） | 157 ＋ 81ms | — | — |
| スクロール（600px×60回、ハイライト1件） | Long Task なし。DOM 変更 789件 | — | 4-1（件数が少なければ問題は出ない） |

- **定義キャッシュの見積もり（5-1）**：会社法の本文（`#provisionview` の innerHTML、2.99MB）について、ページ側で同じ処理を再現した。innerHTML を2回作るのに 51ms、UTF-8 エンコードと SHA-256 に 26ms で、合計約 77ms が毎ページの固定費になる。社内計測の「キャッシュヒット時 80.5ms」とほぼ一致するため、ヒットしたときの所要時間の大半はこの検証処理だと考えられる。
- **コンソール**：民法・会社法の読み込み中と操作中に、エラーや例外は出なかった。

### 12-4 実測で確認できなかったもの
- **Service Worker の起動回数やロック待ち（3-1〜3-4）**：ページ側から観測する手段がない。`chrome://serviceworker-internals` や DevTools の SW パネルで、拡張機能を開発モードで計測する必要がある。
- **ポップアップ（7-1、7-2、folderCollapsed の不具合）**：chrome-extension:// のページは操作できないため、コード上の確認にとどまる。手動で再現する手順は次のとおり。
  1. お気に入りのフォルダを折りたたむ。
  2. ポップアップを閉じる。
  3. もう一度開くと、すべてのフォルダが展開されている。
- **ハイライトが多数ある場合のスクロール（4-1、4-2）**：検証のために利用者の実データ（ハイライト）を大量に追加することは避けた。ハイライトが1件の状態では、Long Task は出なかった。
- **Lite の g キー**：スタブ環境ではキー操作が反映されず、計測できなかった。

### 12-5 実測を踏まえた優先順位の更新
1. **Lite の sticky 見出し（6-3）**：修正は小さく、効果は Lite 描画時間の約8割と最大。最優先。
2. **通常表示の g（4-3）**：会社法で 2.6 秒止まる。文単位の重複除去と、分割処理で改善する。
3. **c（4-13）**：0.4〜0.8 秒止まる。正規表現を定数化し、処理を分割する。
4. **Lite のブックマークボタン（6-2）**：数千個の不要なボタンを生成している。
5. 通常表示の読み込み時のブロッキング（民法 1.3秒、会社法 2.7秒）のうち、拡張機能が占める割合は未確認。拡張機能を無効にした状態で同じ計測を行い、差分を取ることを推奨する。
