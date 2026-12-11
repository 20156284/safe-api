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
- 開關記在 `~/.config/safe-api/projects.json`（不寫進專案），按會話目錄生效，子目錄跟隨上層專案。`omp-safe` 隔離會話固定開啟。
- 開啟後怎麼處理工具結果：
  - MCP 工具、讀 URL、帶 `curl`／`wget`／`http://` 的 bash 或 eval 的結果：其中的 JSON 字串整欄換假字，純字母枚舉值（`active`、`PENDING`）和日期保留；5 位以上整數和 4 位以上數字字串換成一致的假 ID；鍵名不變。JSON 以外的 `key="值"`（例如原版 Mobile MCP 預設輸出的 `text="…" label="…"`）同樣整欄換假。
  - 其他文本（含 read／grep 讀本機檔案）：只替換手機號、身份證、銀行卡（Luhn 校驗）、郵箱、JWT、`Bearer` 令牌、`Authorization`／`Cookie` 等標頭值，普通程式碼不受影響。
  - 圖片（例如瀏覽器截圖）直接移除。
  - 脫敏失敗（配置或 pseudonym key 不可用）就隱藏整個結果，只回錯誤碼。
- 前提：`~/.config/safe-api/config.json` 和鑰匙圈裡的 `pseudonym-key` 已就緒，否則開啟後所有工具結果都會被隱藏。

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
| `list` | 無 | 已配置的 App 與別名名稱 |
| `launch` | `app` | 啟動配置裡的 App |
| `screen` | `app` | 元素清單：`role`、`x/y/w/h`、臨時 `id`、狀態；脫敏開啟時文字只給字數 `chars`，輸入框連字數都不給，`key` 只保留開發者寫的 accessibility ID（純 ASCII 代碼名，與可見文字相同或含 5 位以上數字的丟掉） |
| `tap` | `id` | 只收最近一次 `screen` 的 ID；點擊前重讀畫面，ID 過期回 `STALE_ID`，目標元素換了內容或位置回 `SCREEN_CHANGED`（別處在動不管），App 切走回 `APP_NOT_FOREGROUND`，都要求重新 `screen` |
| `swipe` | `app`、`direction` | 在指定 App 前台時滑動（up/down/left/right） |
| `alias` | `alias` | 執行本機配置的步驟（`launch`、`tap` 按 `identifier`、`text`（整段或其中一行）或 `role`＋`index`（screen 裡該角色的第幾個，從 1 數，負數倒數，`-1` 是最後一個）、`swipe`、`wait`；`tap` 加 `"optional": true` 時找不到就跳過），原文比對只在本機做 |

- 脫敏跟 `/ompsafe` 同一個開關：開啟時 OMP 只看 UI 結構和交互，不看內容，不需要按頁面配置；關閉時文字原樣給。`omp-safe` 隔離會話固定開啟。
- 只接受配置裡的裝置，而且必須是模擬器（Mobile MCP 回報為 `simulator`／`emulator`），配置成實機會回 `DEVICE_NOT_SIMULATOR`。同一個 App 可以配成陣列（iOS、Android 各一項），每次調用按順序取第一台在線的模擬器，所以名字只有一個。
- 不提供截圖、存圖、錄影、裝置日誌、完整元素樹、輸入文字、任意 URL 或原始命令。截圖遮罩留到第二版。
- 錯誤只回固定代碼：`CONFIG_MISSING`、`CONFIG_INVALID`、`APP_NOT_CONFIGURED`、`ALIAS_NOT_CONFIGURED`、`ALIAS_STEP_FAILED: <別名>#<步驟>`、`DEVICE_UNAVAILABLE`、`DEVICE_NOT_SIMULATOR`、`APP_NOT_FOREGROUND`、`STALE_ID`、`ID_UNKNOWN`、`SCREEN_CHANGED`、`MOBILE_PARSE_FAILED`、`MOBILE_TOOL_FAILED`、`MOBILE_TIMEOUT`、`MOBILE_UNAVAILABLE`、`REQUEST_INVALID`、`INTERNAL`。

配置第一個 App

1. 本目錄先 `bun install`（裝原版 Mobile MCP 與 mobilecli），需要 `node`。
2. 查裝置 ID：iOS 模擬器用 `xcrun simctl list devices booted` 的 UDID；Android 模擬器用 AVD 名稱（`~/Library/Android/sdk/emulator/emulator -list-avds`），不是 `emulator-5554` 這種 adb 序號。
3. 按 `examples/mobile.example.json` 寫 `~/.config/safe-api/mobile.json`，`chmod 600`。`apps` 的 `id` 填 bundle ID／包名；名字隨你起，對話裡就用這個名字；別名步驟裡的 `text` 只在本機比對，不會回給 OMP。
4. 開好模擬器，在 OMP 裡讓它先 `safe_mobile {action:"list"}`，再 `launch`、`screen`。

啟動與停用

- 隔離會話：在工作目錄執行 `omp-safe`，固定脫敏；`omp-safe audit` 會確認 `safe_mobile` 已暴露、原版 Mobile MCP 沒有暴露。
- 平常的 omp 會話：擴展已透過軟連結載入，`safe_api`、`safe_mobile` 都是常駐頂層工具（不藏在 `xd://` 裡），`safe_mobile` 跟 `/ompsafe on|off` 走；改了擴展要重開 omp 才生效。
- 停用某個 App 或別名：從 `mobile.json` 刪掉；整個停用：刪掉 `mobile.json`（之後調用只回 `CONFIG_MISSING`）。不要把原版 Mobile MCP 另外加進任何 `mcp.json`，那樣 OMP 會直接拿到原文。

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
- 字數本身會透露原文長度；瀏覽器、系統元件把 accessibility ID 設成與文字不同的人名時（少見），`key` 仍可能帶出原文。
