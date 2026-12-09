# 飲控日記

可加到 iPhone 主畫面的飲食熱量記錄網頁 App（PWA）。

- 設定減重／維持／增重目標，依 Mifflin-St Jeor 公式算出每日建議熱量
- 逐餐記錄食物熱量，顯示今日剩餘熱量
- 運動紀錄：選運動與時間，依體重用 MET 值估算消耗（(MET-1)×體重×小時），加回當天可吃熱量
- 14 天紀錄與體重紀錄
- 資料只存在手機（localStorage，另存一份到 IndexedDB 備援），不上傳；可匯出／匯入 JSON 備份

安裝：用 iPhone Safari 開啟 GitHub Pages 網址 → 分享 → 加入主畫面。

## 智慧鏡頭（AI 分析）

在「今日」頁點「智慧鏡頭：拍照分析這餐」，拍照或選照片後，Claude AI 會列出這餐的食物、份量與估計熱量，可修改後一次加入。
可選用 Google Gemini（有免費額度）、Claude 或 OpenAI，需要自己的 API 金鑰（在「目標」頁設定，只存在手機）。Claude 用 `claude-opus-5-5`，OpenAI 用 `gpt-6.2-astra`，Gemini 用 `gemini-3.8-flash`。`anthropic-sdk.js` 是 `@anthropic-ai/sdk@1.14.0` 的瀏覽器打包版。

## 朋友功能（Supabase）

- `config.js` 放 Supabase 專案網址與 publishable key（可公開）
- `supabase-setup.sql` 在 Supabase SQL Editor 執行一次，建立資料表、RLS 權限、函式與照片儲存空間
- 登入後飲食紀錄同步到雲端；朋友只能透過 `friend_day` / `friends_overview` 函式讀取，並依對方的分享設定（飲食＋照片／只有飲食／只有熱量）遮蔽
- `supabase.js` 是 `@supabase/supabase-js@2.119.2` 的瀏覽器打包版

## 聊天推播通知
- `supabase-push.sql`：推播訂閱表 `push_subs`、內部設定 `push_config`（只有 Edge Function 讀得到）、`save_push_sub` / `delete_push_sub`，以及新訊息觸發器（用 pg_net 呼叫 Edge Function）
- `supabase/functions/push/index.ts`：Edge Function `push`（需關閉 JWT 驗證；以 `x-push-secret` 驗證觸發器）。第一次呼叫時自動產生 VAPID 金鑰並存進 `push_config`
- iPhone 需 iOS 16.4 以上，且要從主畫面圖示開啟 App 才能開啟通知
