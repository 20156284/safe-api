safe-api：OMP 本機脫敏外掛

三種用法，都是 OMP 原生擴展（`registerTool`、`registerCommand`、`tool_result` 事件），不依賴 Claude Code，不改任何前端、後端、App 或正式環境：

- `safe_api` 工具：OMP 只能傳「接口名稱 + 白名單查詢參數」，真實請求、憑證、按欄位白名單脫敏都在獨立的 broker 進程裡完成。最精確。
- `safe_mobile` 工具：OMP 只能對配置好的模擬器 App 讀畫面、點臨時 ID、滑動、跑別名；原版 Mobile MCP 是本機子程序，脫敏開啟時 OMP 只看到 UI 結構，看不到內容。
- `/ompsafe` 開關：按專案開啟後，任何工具（bash、read、MCP 包括 Chrome DevTools）回來的資料，在進入模型上下文和會話記錄之前先交給 broker 脫敏。發出去的請求不攔。這是兜底，識別不如欄位白名單精確。

```
OMP（模型）──safe_api{endpoint, query}──▶ extension/index.ts
                                            │ spawn（最小環境變量、stderr 丟棄）
                                            ▼
                                   broker/main.ts（獨立進程）
                     讀 ~/.config/safe-api/config.json、鑰匙圈憑證
                     GET 真實接口 → 白名單欄位脫敏 → stdout 一行 JSON
```

安裝與在線更新（macOS，需要 `omp`、`bun`；用 `safe_mobile` 另需 `node`）

```bash
omp plugin install github:20156284/safe-api      # 裝進主 profile，重開 omp 生效
mkdir -p ~/.local/bin && ln -sf ~/.omp/plugins/node_modules/safe-api/bin/omp-safe ~/.local/bin/omp-safe
omp plugin upgrade safe-api                      # 之後隨時拉最新版
```

裝好後按下文「配置第一個真實接口」寫本機配置；配置、金鑰都只在本機，不在本倉庫。

目錄

- `broker/`：獨立程式。`config.ts` 配置與查詢參數校驗，`secrets.ts` 讀鑰匙圈／600 檔案，`mask.ts` 欄位白名單，`fake.ts` 假 ID 與假字。
- `extension/index.ts`：OMP 擴展，註冊 `safe_api` 工具、`/ompsafe` 命令和工具結果脫敏；`extension/mobile.ts` 註冊 `safe_mobile`；`extension/state.ts` 記錄各專案開關。
- `broker/mobile.ts`：`safe_mobile` 常駐進程，`mcp.ts` 拉起原版 Mobile MCP，`screen.ts` 過濾元素與畫面指紋，`mobile-config.ts` 讀本機配置。
- `broker/generic.ts`：`/ompsafe` 用的兜底脫敏（JSON 整欄換假、格式識別）。
- `bin/omp-safe`：隔離啟動；`omp-safe audit` 不調模型，列出實際暴露的工具。
- `profile/config.yml`：隔離會話的 `--config` 覆蓋層。
- `examples/config.example.json`：真實接口模板；`examples/demo.config.json`：合成接口；`examples/mobile.example.json`：`safe_mobile` 配置模板。
- `test/`（只在本機，gitignore）：合成上游、broker 驗證、真實 OMP 會話洩漏掃描。

安全邊界

- 只支援 `GET`，URL 寫死在配置裡；OMP 不能傳 URL、標頭或路徑，未聲明的查詢參數直接拒絕。
- 不跟隨重定向（避免把憑證帶到別的主機），超時、超大回應、非 JSON 都只回固定錯誤碼。
- 憑證只在 broker 進程內解析：`keychain:<account>`（鑰匙圈 service 固定為 `safe-api`）或 `file:<path>`（必須 chmod 600）。配置的 `headers` 不允許出現 `Authorization`／`Cookie`／`X-Api-Key`，只能走 `auth`。
- 回傳內容、錯誤訊息都不含上游原文；broker 不寫日誌，擴展不記錄 stderr。
- 未知欄位預設丟棄，只回報數量（不回報欄位名，避免動態鍵洩漏）；`"unknownFields": "error"` 改為直接報錯。

欄位規則（`fields` 為「路徑 → 規則」）

路徑用 `.` 取屬性、`[]` 取陣列元素，根是陣列時以 `[]` 開頭，例如 `data.list[].name`、`[].employeeId`。

| 規則 | 效果 |
| --- | --- |
| `"keep"` | 原樣輸出，只接受 string／number／boolean／null |
| `{"type":"keep","enum":[...]}` | 原樣輸出，但值必須在列舉內，否則整個請求失敗 |
| `"id:<命名空間>"` | 假 ID：同命名空間內一一對應，跨接口、跨次調用都一致；數字保持位數、數字字串保持長度與前導零 |
| `"text"` 或 `{"type":"text","stars":N｜[min,max]}` | 整欄換成假字，保留長度、空白與換行，然後每隔 N（或 min～max）個字打一個 `*` |
| `"drop"` | 明確刪除 |

- `null` 在任何規則下都保持 `null`；陣列、分頁數字按配置原樣保留結構。
- 型別和配置不符（例如配置成文字卻收到物件）一律失敗，只回 `MASK_TYPE: <配置路徑>`。
- `errorFields`：非 2xx 時用這套白名單脫敏錯誤體；不配置就只回狀態碼。
- `defaults.textStars`／接口級 `textStars`：`"text"` 簡寫的預設打星方式。

配置第一個真實接口

1. 只需要欄位名稱或合成範例，不要把真實回應貼給 AI。按 `examples/config.example.json` 寫 `~/.config/safe-api/config.json`，並 `chmod 600`。
2. 在終端（不是 OMP 裡）把金鑰存進鑰匙圈，`-w` 留空會互動輸入，不進 shell 歷史：

   ```bash
   security add-generic-password -s safe-api -a pseudonym-key -w "$(openssl rand -hex 32)"
   security add-generic-password -s safe-api -a prod-token -w
   ```

   `pseudonym-key` 決定假 ID 的映射，換了 key 所有假 ID 都會變；不要給 AI 看，數字 ID 的置換是可逆的。
3. 首次在隔離 profile 登入模型：`omp-safe` 後輸入 `/login`。隔離 profile 有自己的登入庫；沒有從主 profile 複製憑證，因為 OAuth refresh token 會輪換，兩邊共用同一份容易把主 profile 擠下線。
4. `omp-safe audit` 確認只有白名單工具，然後在 OMP 裡讓它先無參數調用 `safe_api` 看接口清單。

`/ompsafe` 專案開關

- 安裝後主 profile 即載入，所有專案預設關閉。
- 在 OMP 裡輸入 `/ompsafe` 選 on/off，或直接 `/ompsafe on`、`/ompsafe off`、`/ompsafe status`。狀態列顯示 `safe:on` / `safe:off`。
- 開關記在 `~/.config/safe-api/projects.json`（不寫進專案），按會話目錄生效，子目錄繼承上層設定，明確開關只影響該目錄及其下層。狀態檔損壞時保護輸出並拒絕覆寫。`omp-safe` 隔離會話固定開啟。
- 開啟後怎麼處理工具結果：
  - MCP 工具、讀 URL、帶 `curl`／`wget`／`http://` 的 bash 或 eval 的結果：其中的 JSON 字串整欄換假字，常見敏感欄位（如 password、token、name）直接隱藏，其他純字母枚舉值（`active`、`PENDING`）和日期保留；5 位以上整數和 4 位以上數字字串換成一致的假 ID；鍵名不變。JSON 以外的 `key="值"`（例如原版 Mobile MCP 預設輸出的 `text="…" label="…"`）同樣整欄換假。
  - 其他文本（含 read／grep 讀本機檔案）：只替換手機號、身份證、銀行卡（Luhn 校驗）、郵箱、JWT、`Bearer` 令牌、`Authorization`／`Cookie` 等標頭值，普通程式碼不受影響。
  - 圖片（例如瀏覽器截圖）直接移除。
  - 脫敏失敗（配置或 pseudonym key 不可用）就隱藏整個結果，只回錯誤碼。
- 前提：`~/.config/safe-api/config.json` 和鑰匙圈裡的 `pseudonym-key` 已就緒，否則開啟後所有工具結果都會被隱藏。

Antigravity 與 Codex 共用開關

- `bun --no-env-file /path/to/safe-api/bin/ompsafe.ts status` 從目前目錄讀取 OMP 的專案設定。只在使用者要求時把最後一個參數換成 `on` 或 `off`。不指定參數只查狀態。
- 若沿用本機技能的路徑，將 `~/Agent/mcp/ompsafe.ts` 連到倉內的 `bin/ompsafe.ts`，將 `skills/ompsafe` 連到兩端的技能目錄。技能預設使用 Homebrew 的 Bun。OMP 與 Antigravity 用 `/ompsafe status`，Codex 用 `$ompsafe status`。
- 啟用自動過濾需分別登記同步 `PostToolUse` 命令。請使用 Bun 與入口的絕對路徑，傳入 `--no-env-file`，在入口路徑後附上宿主參數。保留既有鉤子，勿覆蓋整份設定。
- Codex 在 `~/.codex/hooks.json` 使用參數 `codex`，逾時 15 秒。透過 `/hooks` 審核命令後才會執行。支援的文字結果沿用 OMP 過濾器。內容改變時以攔截訊息傳回，程式碼模式可能顯示失敗，原動作可能已完成。
- Antigravity 在 `~/.gemini/config/hooks.json` 使用參數 `agy`，匹配全部工具。此版鉤子沒有原始結果可供逐欄過濾。開啟時保留已登記的安全工具，整段隱藏其他工具結果。
- 這些鉤子只處理宿主交給它們的回傳。直接呼叫、啟動失敗、逾時、本機輸出及歷史紀錄仍可能保留原文。處理敏感資料時優先使用從來源脫敏的安全工具。

啟用與停用

- `safe_api` + 隔離會話：在要工作的目錄下執行 `omp-safe`。
- 主 profile：用 `/ompsafe` 按專案開關；整個外掛不想載入時 `omp plugin disable safe-api`。
- 暫停某個接口：從 `config.json` 刪掉該接口。
- 完全移除：

  ```bash
  omp plugin uninstall safe-api && rm -f ~/.local/bin/omp-safe
  rm -rf ~/.config/safe-api ~/.omp/profiles/safe-api
  security delete-generic-password -s safe-api -a prod-token
  security delete-generic-password -s safe-api -a pseudonym-key
  ```

隔離會話（`omp-safe`）做了什麼

`safe_api` 只保護經過它的請求。隔離會話把其他能直接碰到正式資料的入口關掉：

| 入口 | 處理 |
| --- | --- |
| 其他 MCP（含 Chrome DevTools） | 獨立 profile，`mcp.json` 必須為空；Claude／Codex／Cursor 等外部配置來源全部停用；目錄下有 `.omp/mcp.json` 時拒絕啟動 |
| 終端、eval、launch、computer | 停用，且不在工具白名單 |
| 瀏覽器、讀 URL、web_search、GitHub | 停用（`read` 讀 URL 會回 `URL reads are disabled by settings.`） |
| 其他擴展、技能、記憶 | 只載入 `safe_api` 擴展（`--trusted-extension`），`--no-skills`，`memory.backend: off` |
| 讀本機敏感目錄 | `~/.config/safe-api`、`~/.omp`、`~/Library/Keychains` 設為 restricted，每次讀寫都要你手動批准 |

工具白名單：`safe_api, safe_mobile, read, grep, glob, edit, write, todo`。`read`/`grep` 仍能讀工作目錄的檔案，請不要在含正式資料匯出檔、`.env` 正式憑證的目錄裡啟動。

**5T 與 8T 的獨立診斷**

- 在已配置的五區工作目錄或對應 Bot，`safe_mobile` 只傳 `{"action":"deviceStatus"}`。不用領模擬器。只認本機私有 `~/.config/safe-api/test-phones.json` 的兩個裝置摘要與 USB 型號，未綁定不自動配對。回覆僅含別名和狀態。`ready` 表示已連線且 ADB 已授權，只有 `unauthorized` 才表示未授權。
- 留在原授權目錄。舊會話可依 `flutter-ui-check` 使用內建 `broker/device_probe.py --status`。僅在明確授權獨占離線自檢時，才用同一工具的 `--self-test`。只有一台需要補測時，僅將最後的參數改成 `--self-test-5t` 或 `--self-test-8t`，不重跑已通過的裝置。需本機 macOS、JDK 17、Android SDK 35 與 Build Tools 35.0.0。工具逐台檢查空閒狀態，臨時編譯、安裝、啟動、核對前景並移除自己的無權限樣本。不能指定 APK、裝置、網址或業務包名。自檢通過不代表業務功能通過。

`safe_mobile`：操作模擬器上的 App

```
OMP ──safe_mobile{action, app, id, direction, alias}──▶ extension/mobile.ts
                                                         │ 常駐子進程（最小環境變量、stderr 丟棄）
                                                         ▼
                                            broker/mobile.ts ──stdio──▶ 原版 Mobile MCP（@mobilenext/mobile-mcp，跟 npm 最新版，關閉遙測）
                              讀 ~/.config/safe-api/mobile.json；原始元素樹、臨時 ID 對應的座標、畫面指紋都只留在這個進程
```

| action | 參數 | 效果 |
| --- | --- | --- |
| `list` | 可選 `repo` | 選倉並取得 App、別名、領用資訊。切倉前歸還裝置。 |
| `iosClaim` | 無 | 在已選的工作區倉庫建立本會話獨占的全新普通 iPhone 模擬器。只提供 Safari，不接管現有裝置。 |
| `openLocal` | `url` | 用這台模擬器的 Safari 開啟本機 HTTP 測試頁。主機限 127.0.0.1 或 localhost，顯式埠號 1024 至 65535。 |
| `rotate` | `orientation` | Safari 在前景時切至 `portrait` 或 `landscape`，回讀確認方向。舊元素 ID 隨即失效。 |
| `iosRelease` | 無 | 回收本會話建立的測試機，連同其測試資料一併移除。 |
| `launch` | `app` | 啟動配置裡的 App |
| `screen` | `app` | 僅回角色、位置、大小、狀態、臨時 ID、當頁匿名 key。已知非輸入控件可回字數。 |
| `tap` | `id` | 只收最近一次 `screen` 的 ID；點擊前重讀畫面，ID 過期回 `STALE_ID`，目標元素換了內容或位置回 `SCREEN_CHANGED`（別處在動不管），App 切走回 `APP_NOT_FOREGROUND`，都要求重新 `screen` |
| `swipe` | `app`、`direction` | 在指定 App 前台時滑動（up/down/left/right） |
| `alias` | `alias` | 使用 list 的本次別名 ID。只執行已知且獲授權的步驟。 |
| `longPress`、`doubleTap` | `id` | 重新核對最新畫面的元素後長按或雙擊。 |
| `back` | `app` | Android 返回鍵。 |
| `type` | `app`、`inputRef` | 工作區 App 已聚焦的輸入框，只用合成測試值，不自動送出。輸入可能出現在本機程序參數，勿使用正式憑證。 |

- safe_mobile 固定脫敏。原始 UI 資料只在本機比對。其他工具另按各自設定處理。
- 模擬器池的本機配置放在 `~/.config/safe-api/workspaces.json`，例如 `{"/absolute/workspace":{"project":{"alias":"demo","labels":[]}}}`。換機更新根路徑及本機配置。可指定 id 鎖定 Android 包名，未指定時讀 debug output-metadata.json。labels 只列可公開的安全別名，步驟從 aliases/demo.json 讀取。輸入值放在同一設定目錄的 inputs/對照名.json，檔案權限設為 600。多層子倉使用 encodeURIComponent(工作區名 + "/" + 相對倉路徑) 作檔名，讓副本與原倉分開。
- Android 用回傳的 pool 執行 `node <pool> claim --pid <pid> --who <who>`，再 list 核對 serial。用後 `node <pool> release <serial> --pid <pid> --who <who>`。同一個 OMP 會話共用同一台模擬器。專用模擬器可明確指定 SAFE_MOBILE_CONFIG，禁止由靜態配置接管池中裝置。
- 工作區測 iPhone Safari 時，先 `list` 選倉，不領 Android。依次執行 `iosClaim`、`openLocal`、`screen`（`app` 填 `Safari`），用臨時 ID 操作。轉屏後重新 `screen`。測試頁只用本地合成資料，不在網址放憑證。開啟成功代表已切到 Safari，頁面是否就緒需另驗。完成或受阻時都要 `iosRelease`。若會話看不到新動作，用新 OMP 進程載入擴展。
- 只接受配置裡的裝置，而且必須是模擬器（Mobile MCP 回報為 `simulator`／`emulator`），配置成實機會回 `DEVICE_NOT_SIMULATOR`。同一個 App 可以配成陣列（iOS、Android 各一項），每次調用按順序取第一台在線的模擬器，所以名字只有一個。
- 不回傳原圖、裝置日誌、剪貼簿或完整元素樹。禁止任意命令和原文輸入，開啟網址只接受上述本機測試頁。
- 錯誤只回固定代碼。APP_WINDOW_UNCONFIRMED 代表無法辨識唯一視窗，請核對前台。逾時後先查操作結果，避免重複送出。STALE_ID 或 SCREEN_CHANGED 時重新讀取畫面，APP_NOT_FOREGROUND 時先核對目標。

配置第一個 App

1. 本目錄先 `bun install`（裝原版 Mobile MCP 與 mobilecli），需要 `node`。
2. 查裝置 ID：iOS 模擬器用 `xcrun simctl list devices booted` 的 UDID；Android 模擬器用 AVD 名稱（`~/Library/Android/sdk/emulator/emulator -list-avds`），不是 `emulator-5554` 這種 adb 序號。
3. 按 `examples/mobile.example.json` 寫 `~/.config/safe-api/mobile.json`，`chmod 600`。`apps` 的 `id` 填 bundle ID／包名；名字隨你起，對話裡就用這個名字；別名步驟裡的 `text` 只在本機比對，不會回給 OMP。
4. 開好模擬器，在 OMP 裡讓它先 `safe_mobile {action:"list"}`，再 `launch`、`screen`。

啟動與停用

- 隔離會話：在工作目錄執行 `omp-safe`，固定脫敏；`omp-safe audit` 會確認 `safe_mobile` 已暴露、原版 Mobile MCP 沒有暴露。
- 平常的 omp 會話：擴展已透過軟連結載入，`safe_api`、`safe_mobile` 都是常駐頂層工具（不藏在 `xd://` 裡），`safe_mobile` 始終脫敏；改了擴展要重開 omp 才生效。
- 停用某個 App 或別名：從 `mobile.json` 刪掉；同時停用靜態配置和工作區配置需移除 `mobile.json` 和 `workspaces.json`（之後調用只回 `CONFIG_MISSING`）。不要把原版 Mobile MCP 另外加進任何 `mcp.json`，那樣 OMP 會直接拿到原文。

升級原版 Mobile MCP

- `package.json` 寫 `latest`，實際版本由 `bun.lock` 固定；只透過 `bin/update-mobile-mcp`（或 `bun run update-mobile`）升級。
- 腳本先 `bun update` 到最新版；版本有變就自動開 iOS 模擬器和 Android 模擬器 `safe_mobile_test`，跑型別檢查、`test/mobile-daemon.ts`、`test/mobile-e2e.ts`（真實 OMP 會話，會用到 haiku 額度）、`omp-safe audit`。
- 任何一項失敗就把 `bun.lock` 回退到舊版並重裝，失敗現場留在 `.tmp/mobile-*`；全部通過才採用新版。版本沒變時直接結束，`--test` 強制再測一遍。

驗證

```bash
bun install
bunx tsc --noEmit -p .   # 型別檢查
bun test/verify.ts       # broker：正常、未知欄位、錯誤、超時、重定向、參數白名單、金絲雀
bun test/e2e.ts          # 真實 OMP 會話（haiku）走 safe_api，掃描工具輸出、會話檔、~/.omp 新寫入檔案
bun test/e2e-hook.ts     # 真實 OMP 會話：/ompsafe on → bash curl、read 結果脫敏 → /ompsafe off
bun test/mobile-daemon.ts ios|android   # safe_mobile：合成頁面上的讀畫面、點擊、滑動、別名、過期 ID、畫面變化、App 切走、實機拒絕
bun test/mobile-e2e.ts ios|android      # 真實 OMP 會話走 safe_mobile，掃描假姓名、假備註
bin/omp-safe audit       # 隔離會話實際暴露的工具
```

合成樣本的敏感值每次運行隨機生成（含隨機 NONCE），所以掃描結果不會被歷史文本干擾。

以後：讓瀏覽器畫面也用脫敏回應

第一版不碰瀏覽器。之後可另做專案外的本機測試代理：前端開發伺服器把 API 前綴代理到 `127.0.0.1` 上的代理，代理復用同一套 `broker` 配置與脫敏（同一個 pseudonym key，假 ID 與 OMP 看到的一致），只放行配置過的路徑；Chrome DevTools MCP 只連這個開發站點，不連正式站點。屆時需要解決的是假 ID 反查（詳情頁用假 ID 回查真實資料），需在代理內維護假→真映射，不交給 OMP。

已知限制

- 只支援 `GET` 和查詢參數；路徑參數（如 `/employees/{id}`）、POST 查詢、登入換 token 流程還沒做。
- 物件以動態值為鍵（如 `{"10234": {...}}`）的結構還不支援，會被當作未知欄位丟棄。
- 非純數字的短字串 ID 用雜湊生成，極少數情況可能撞號；純數字 ID 是置換，不會撞號。
- 長度與換行保留本身會透露原文長度，這是為了保留畫面效果的取捨。
- `/ompsafe` 是兜底：純文本裡的人名、地址等自由文字認不出來，只有 JSON 值和固定格式（手機、證件、卡號、郵箱、令牌）會被替換；要精確就用 `safe_api` 配欄位。
- `/ompsafe` 只改交給模型和寫進會話的結果；工具執行過程中終端畫面的實時輸出仍是原文（只在本機螢幕上）。
- bash 是否按 JSON 處理靠命令裡的 `curl`／`wget`／`http://` 等字樣判斷；用腳本間接請求時只做格式識別。
- `safe_mobile` 脫敏時多個元素可能同角色、同字數（例如兩個 3 個字的按鈕），只能靠座標或 `key` 區分；App 給關鍵控件加 accessibility ID 會好用很多。
- 字數可能透露文字長度。key 僅是本次畫面內的序號。池內 Android App 的 screen、type 都透過 Mobile MCP 的 raw 格式在本機辨識空白輸入框，只取能確認歸屬的單一視窗。每次操作前核對前台與裝置，輸入前另查唯一可見且啟用的焦點。無法核對時不輸入。Flutter 內公開測試值優先走 Marionette enter_text(key, input)，不可傳入本機私密值。
