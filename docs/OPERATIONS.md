# 公開準備と運用手順

更新日: 2026-10-05。GitHub Actionsから本番有効化を反映済み。APIは有効状態。

初期運用は、送信者を限定したCLI向けの試用とする。匿名投稿サービスや一般向けの
共有画面は対象にしない。OSの保守はCloudflareに委ねるが、アプリの更新、利用量、
乱用、秘密の管理、障害対応は運用者が引き受ける。

## 現在の準備状況

- D1 `veil-vault`を作成し、空DBへ`schema.sql`を適用済み。テーブルとインデックスを
  リモートで確認し、本番設定へDB IDを反映した。
- `veil-s.com`のNSとSOAはCloudflareへ委任済み。
  `api.veil-s.com`のCustom Domainを初回デプロイで作成した。
- GitHub `production`環境はmainブランチのみ許可し、`mt4110`の承認を必須にした。
  1人で運用するため本人による承認を許可するが、管理者による承認の迂回は無効。
- 環境Secret `CLOUDFLARE_ACCOUNT_ID`は登録済み。リポジトリVariable
  `PRODUCTION_DEPLOY_ENABLED=false`で継続デプロイは停止中。
- `CLOUDFLARE_API_TOKEN`は本人が作成・登録済み。Secret名と登録日時だけを確認した。
  `PUBLISH_TOKEN`は本人がSecretとして登録済み。WranglerのSecret一覧で
  名前と`secret_text`の種別だけを確認した。登録時のAPIは停止503を確認した。
  ただし、通常変数として登録した旧バージョンには`plain_text`のバインディングが
  残ることを種別だけで確認した。本人から新しい乱数トークンへ交換し、
  パスワードアプリと現在のWorker Secretを更新したとの報告を受けた。
  新旧の値は読み取らず、旧値を再利用しない。
- mainはPRとGitHub Actionsの`verify`成功を必須とし、管理者の迂回、強制Push、
  ブランチ削除を禁止した。1人運用のためPRの第三者レビュー人数は0とし、
  本番への反映は`production`環境で本人が承認する。
- コミット`578240bfd035e2b59cb8d9c92f3772526b8ad9be`のCIとデプロイが成功。
  [初回実行](https://github.com/mt4110/veil-vault/actions/runs/37279931852)は
  `mt4110`が`production`を承認して進めた。
  配置バージョンは`99037380-52ff-4b7d-aebd-d36eb34619c0`。
  Wranglerで専用D1のバインディング、`SERVICE_ENABLED=false`、fetch/scheduledハンドラを
  確認。毎時Cronの登録をデプロイログで確認した。期限切れダミー1件の削除を
  2026-10-05 19:00 JSTの予定実行後に確認済み。
- WAFの`veil-vault-api-rate-limit`は有効。`/api/secrets`配下をIP単位で
  5回/10秒、超過時は10秒Blockとした。初回デプロイ後の連続アクセスで429を確認済み。
- WAFの`veil-vault-require-https`は有効。`api.veil-s.com`への平文HTTPをBlockする。
- Zoneの最低TLSを1.2に設定。TLS 1.3は有効で、Universal SSLはActive。
  `api.veil-s.com`でTLS 1.2/1.3の接続と証明書検証が成功した。
- Python HTTPクライアントの403/error 1010を解消するため、本人の承認後に
  `api.veil-s.com`のHTTPSに限りBrowser Integrity Checkを無効化する構成ルール
  `veil-vault-cli-browser-check`を適用した。
  ルールIDは`735bf8b84baf44b4b943942a8a5d5b19`。
  除外後のPOST/GET/HEADは停止503、平文HTTPは403、連続アクセスはWAFの429を確認した。
  Worker応答の`no-store`、`no-referrer`、`nosniff`も確認した。
  D1の集計SQLでレコード数0を確認したが、WorkerからのD1操作試験とは別の証拠である。

PR #2のマージコミット`f217da0a749cab83c4d29044f1404840b1a9a220`を、本人の
`production`承認後に`deploy_once=true`の手動実行で反映した。
[有効化の実行](https://github.com/mt4110/veil-vault/actions/runs/37286941853)は成功。
配置バージョンは`d4e8df5c-ac3d-4937-bc49-b76291a8f160`、
`SERVICE_ENABLED=true`、専用D1のID、`PUBLISH_TOKEN`の`secret_text`種別を確認した。
毎時Cronもデプロイログで確認した。
`PRODUCTION_DEPLOY_ENABLED=false`は維持し、継続デプロイは停止中。

本番HTTP試験で認証なしPOSTの401、HEADの405・本文なし、存在しないIDのGETの404、
応答の`no-store`・`no-referrer`・`nosniff`を確認した。
本番D1へ直接投入したダミーレコードで、HEAD後のGET成功、再GETの404、
4並行取得の200が1件・404が3件、24時間期限境界の404、取得後の該当行数0を確認した。
WAFを有効にしたまま、認証付き本番試験（現在の実装は`tests/production-api.mjs`、当時は旧`tests/production_api.py`）を
2026-10-05に2回実施し、両方とも全項目成功した。未認証・不正トークンのPOSTは401、
正しいトークンでのダミー暗号文POSTは201、HEADは405、初回GETは200、再GETは404。
別のダミーで4件の同時GETを行い、200が1件・404が3件となった。2回目の結果記録では
`exactly one concurrent success`も成功。スクリプトはトークン、取得ID、応答本文を
結果ファイルへ保存しない。結果JSONは`.local/`にあり、コミット対象外。

Cron確認用に残した期限切れダミー1件は、2026-10-05 19:00 JSTの予定実行後に
存在しないことを集計で確認した。これはそのダミー行についての削除確認であり、
Cronの将来の全実行や物理媒体上の消去を保証するものではない。

## ローカルと本番の境界

| 項目 | ローカル | 本番 |
| --- | --- | --- |
| 構成 | `wrangler.toml` | `wrangler.production.toml` |
| D1 | `--local`の隔離された状態 | 承認して作成したDBのID |
| ホスト | ループバック | `api.veil-s.com`のCustom Domain |
| 初期状態 | `SERVICE_ENABLED=false` | `SERVICE_ENABLED=false` |
| POST認証 | 公開済みダミートークンによる試験 | Worker secretの`PUBLISH_TOKEN` |
| デプロイ | なし | GitHub Actions、`production`環境 |

`SERVICE_ENABLED`が文字列`true`である場合だけAPIが動く。それ以外と未設定は503。
停止中もCronは掃除を続ける。停止はDB破壊・即時全削除ではない。
`PUBLISH_TOKEN`が未設定または不正な形式ならPOSTは503、GETはIDによる取得を続ける。

## 本番を用意する順序

以下は手順書であり、各リモート変更の実行承認を意味しない。

1. Cloudflareでアカウント、料金プラン、`veil-s.com`のZone有効状態、ネームサーバー
   委任、`api.veil-s.com`の既存DNSレコードを確認する。登録状態Activeとは別に確認する。
2. 専用D1を作成し、承認した空DBに`schema.sql`を一度適用する。本番設定の仮IDを
   実際のDB IDに変更する。`CREATE TABLE IF NOT EXISTS`は既存スキーマを更新しない。
   初期スキーマ適用と今後のマイグレーションは、コードのデプロイから分離する。
3. GitHubの`production`環境を作る。対応プランではデプロイ対象をmainに限定し、
   必要な承認ルールを設定する。環境の保護機能はリポジトリ公開範囲とGitHubプランに
   依存するため、環境を作っただけで承認が強制されると考えない。
4. その環境のSecretsへ`CLOUDFLARE_API_TOKEN`と`CLOUDFLARE_ACCOUNT_ID`を登録する。
   トークンは対象アカウント・Zoneに絞る。新規Worker作成にはWorkers Adminが必要で、
   初回用トークンは7日で失効する設定を候補とする。初回後はWorkers Editorへ権限を
   縮小する。Custom Domain設定には`veil-s.com`限定のWorkers Routes Writeが必要。
   バインディングをデプロイするだけならD1を直接操作する権限は不要。
   アカウント範囲のWorkers権限は他のWorkerにも及ぶため、作成前に影響を確認する。
   Global API Keyは使わない。WAF設定用の権限をデプロイトークンに足さない。
   Cloudflare/GitHubの管理アカウントは多要素認証と回復手段を確保する。
5. 本番設定が閉じた状態で`python3 scripts/check_deploy.py`を実行する。
   対象DB・ホスト・Cronの差分をレビューし、初回デプロイ承認後、mainの手動実行で
   `deploy_closed=true`を指定する。`--require-closed`が有効状態の設定を拒否する。
   継続デプロイのVariableはfalseのままでよい。main以外の手動実行はデプロイしない。
   継続運用を別途承認した後だけ`PRODUCTION_DEPLOY_ENABLED=true`にする。
   以降のmain更新でも`production`環境の承認は必要になる。
6. 初回はAPIが503のままデプロイする。Custom DomainはDNSと証明書の変更を伴う。
   HTTPS接続、未公開のworkers.dev/preview URL、Cron登録、D1バインディングを確認する。
7. Worker secretの`PUBLISH_TOKEN`を安全な入力経路で登録し、WAFと監視を準備する。
   本番を有効化する変更（`SERVICE_ENABLED=true`）をレビューしてからデプロイする。
   継続デプロイを無効のまま反映する場合はmainで`deploy_once=true`を指定する。
   この入力はmainの設定をそのまま反映するため、有効化も停止もできる。
   `deploy_closed=true`の停止状態チェックと`production`環境の本人承認は維持する。
8. ダミー暗号文だけで認証拒否、送信→取得→再取得404、HEAD非消費、停止503を確認する。
   本番ではWAFを維持したまま4並行取得を確認する。24並行取得はローカル試験の証拠とする。
   期限境界とCron動作は専用のダミー検証データで別途確認する。
   `veil-env`との実際の暗号文・鍵の互換性が未確認なら実シークレットを投入しない。

自動デプロイはClippyだけでなく、Wasmビルド、認証・停止・入力・並行取得・GC・D1障害
のローカル統合検証、Cargo/npm依存の既知脆弱性チェックを通過してから動く。
監査は`Cargo.lock`とnpm Lockfileが対象であり、未知の脆弱性やインストールした
ビルドツール全体の無欠陥を保証しない。本番スキーマを自動変更するコマンドは含めない。
ActionsはSHA固定、`contents: read`、checkoutの認証情報永続化なし。
CIに本番Secretsを渡さず、デプロイJobのWrangler Actionにだけ渡す。
この構成でも信頼したmainのコードは秘密を使える。管理アカウントとmainの保護が必要。

## 秘密の扱い

送信認証トークンは復号キーとは別物。32バイトの暗号学的な乱数を64文字の小文字hexに
した値を使い、パスワード・UUID・テストの`a`64文字を本番用に流用しない。
共有トークンは初期の少人数試用に限定する。利用者別の失効・監査・クォータは未実装。

- `PUBLISH_TOKEN`: Cloudflare Worker secretと送信クライアントの安全な保存先。
  GitHubに置かない。POSTの`Authorization: Bearer …`で送り、URL・本文に置かない。
- `CLOUDFLARE_API_TOKEN`: GitHub `production`環境のSecret。クライアントに配らない。
- 復号キー: クライアントだけで扱う。Cloudflareへ送らない。
- GETのUUID: 取得権限。ログ、チケット、通知、監視URLに残さない。

トークンを生成・登録する際は、画面録画やログへの表示、シェル履歴・コマンド引数への
値の展開を避ける。Worker secretの登録はダッシュボードの秘密入力、または権限600の
一時ファイルからWranglerの標準入力を使う。ローカルの`.dev.vars`も秘密を含むので
コミットしない。登録したトークンを含むファイルの削除は対象を確認して承認後に行う。

通常変数に入れてしまった値は、現在の設定をSecretへ変更しても過去のWorker
バージョンに残り得る。公開前に別の乱数値へ交換する。旧バージョンへのロールバックは
古い値と保存方式を復元し得るため行わず、Secretを使う設定から新しい停止バージョンを
デプロイする。Secret登録の確認は名前と種別のみで行い、値を取得・表示しない。

## WAFレート制限

2026-10-05に確認した公式仕様では、Freeは1ルール、10秒の計数・緩和期間、IPによる計数。
式はPathとVerified Botに限定され、HostやMethodで絞れない。
そのため「apiホストのPOSTのみ、5回/10秒」はFreeでそのまま設定できない。

初期試用では次のPath式、5回/10秒、Block、緩和10秒を適用済み。
ルールIDは`b26a77613a84402d9640db3b1118bf54`。
値は実利用前にCLIの正常な操作頻度と共有IPへの影響を確認して調整する。

```text
starts_with(http.request.uri.path, "/api/secrets")
```

FreeではZone内の同じパスを使う別ホストやGETも対象になる。影響範囲を確認できない
場合は適用を止め、対応プラン・別の保護方式を検討する。JSON APIにブラウザー向け
Challengeを返さない。実際の429とCLIの扱いを確認する。WAFの応答はWorkerを通らず、
WorkerのJSON形式や応答ヘッダーと同じとは限らない。

カウンターはデータセンター単位で遅延があり、許容件数・世界全体の投稿数・費用を
厳密には制限しない。分散IP、トークン漏えい、同じIPの複数利用者を考慮する。
Workerの起動やD1利用量がゼロになる保証でもない。Freeの上限到達はサービス停止に
つながり、Paidでは追加料金があり得る。料金プランを自動変更しない。

## HTTPS

カスタムルール`veil-vault-require-https`で、次の条件に一致する通信をBlockする。
ルールIDは`bff7e7c9b886498d96cb66e33ed33616`。

```text
(http.host eq "api.veil-s.com" and not ssl)
```

このルールはHTTPで受信してから遮断するため、平文通信に含めたトークンやIDの
盗聴を防げない。クライアントは最初のリクエストからHTTPSを使い、証明書を検証する。
サービスの疎通試験でもHTTPに秘密や実際の取得IDを送らない。

`veil-s.com`の最低TLSは1.2、TLS 1.3は有効。最低TLSの設定はZone全体へ及ぶ。
Universal SSLのActive表示だけではAPIのDNS・証明書・Worker経路の疎通を証明しない。
Custom Domain作成後に`api.veil-s.com`でTLS 1.2/1.3とHTTP遮断を確認する。

## 掃除と監視

時刻はUnix秒なので、掃除は実装済みの次のSQLを使う。
文字列を返す`datetime('now', '-1 day')`との比較へ置き換えない。

```sql
DELETE FROM secrets WHERE created_at <= unixepoch() - 86400;
```

`created_at`のインデックスが掃除の走査量を抑える。削除とインデックス更新もD1利用量
に含まれる。GCが遅延してもGET側の期限判定は有効だが、保管期間は掃除の成功まで延びる。

初期はCloudflareの集計メトリクスでWorkerリクエスト数・エラー・CPU、D1の読み書き行数・
保存量、WAFの緩和件数を確認する。通知を設定できる対象とプランを確認し、利用枠逼迫・
エラー増加時の対応担当を決める。監視に実際のGET URLを使うとデータを消費する。
本文・ヘッダー・IDを通知やエラー追跡サービスへ送らない。

Observabilityは無効。Cron失敗は固定文字列をconsoleへ出すが、worker-rsの現行scheduled
ハンドラはエラーを戻さないため、実行が成功表示でも掃除成功の証拠にはならない。
最初はCron実行状況と、集計SQLによる期限切れ件数（本文・IDなし）を確認する。
継続する期限切れの滞留は障害として扱う。自動アラート配線は本番アカウント確認後に行う。
ログを有効にするなら、URLに含まれるBearer IDの保持・アクセス権・外部転送を先に決める。

## 緊急停止・復旧

1. 自動デプロイを無効化し、進行中のデプロイを確認する。設定変更が直後のmain更新で
   上書きされない状態にする。
2. 緊急時はダッシュボードで`SERVICE_ENABLED=false`を反映し、実際のPOST/GETの503を
   確認する。通常時は同じ変更をActionsから反映する。反映中の既存リクエストまで
   巻き戻るわけではない。停止してもWorkerの呼び出し自体は残るため、大量アクセス時は
   WAFでの遮断など前段の操作も対象と影響を確認して行う。
3. 漏えいした秘密を失効・交換する。共有送信トークンの交換は全送信者に影響する。
4. 原因と集計利用量を確認し、修正を検証してから再開する。実行時設定の緊急変更を
   リポジトリにも反映し、次のデプロイとの差異をなくす。

WorkerのロールバックはDBを巻き戻さない。DBを削除前へ復元すると、取得済み暗号文が
復活する可能性がある。通常の復旧に本番D1のTime Travelを使わない。
調査用の復元は隔離して行い、復元DBを公開バインディングへ接続しない。
どうしても復元する場合は停止したまま承認・データ再公開の判断を行う。
新しい空DBへの切替は再公開を避けるが未取得データを失うため、これも明示承認が必要。

## 公式資料

- [WAFのプラン別仕様と計数の制限](https://developers.cloudflare.com/waf/rate-limiting-rules/)
- [CloudflareのGitHub Actions](https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/)
- [APIトークン権限](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)
- [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
- [Workersの権限とバインディングのアクセス](https://developers.cloudflare.com/workers/authorization/workers/)
- [D1料金とFree上限到達時の動作](https://developers.cloudflare.com/d1/platform/pricing/)
- [Worker集計メトリクス](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/)
- [GitHubのActionsセキュリティ](https://docs.github.com/en/actions/reference/security/secure-use)
- [GitHubの環境保護とプラン](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
