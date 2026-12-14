<!-- omit in toc -->
# 00. 全体設計

<!-- omit in toc -->
## 目次

- [1. 作るもの](#1-作るもの)
- [2. 要件](#2-要件)
- [3. アーキテクチャ](#3-アーキテクチャ)
- [4. 処理フロー](#4-処理フロー)
- [5. 脅威と対策](#5-脅威と対策)
- [6. 設計判断（ADR）](#6-設計判断adr)
- [7. 3つのサービスの役割整理](#7-3つのサービスの役割整理)
- [8. コスト見積もり](#8-コスト見積もり)
- [9. 各 Phase で答えられるようになりたい問い](#9-各-phase-で答えられるようになりたい問い)

---

## 1. 作るもの

「ログインしたユーザーだけが、自分のファイルをアップロード・閲覧できる」プライベートなファイル共有アプリ

```text
① サインアップ / ログイン        … Cognito
② ファイルを選んでアップロード   … S3 署名付きURL（ブラウザ → S3 へ直接 PUT）
③ 自分のファイル一覧を表示       … API Gateway + Lambda
④ ファイルを開く / ダウンロード  … CloudFront 署名付きURL（エッジから配信）
```

---

## 2. 要件

### 機能要件

| # | 要件 |
| --- | --- |
| F1 | ユーザーはメールアドレスでサインアップ・ログインできる |
| F2 | ログインユーザーは画像 / PDF をアップロードできる（1ファイル 10MB まで） |
| F3 | ログインユーザーは自分がアップロードしたファイルの一覧を見られる |
| F4 | ログインユーザーは自分のファイルを閲覧・ダウンロードできる |

### 非機能要件（セキュリティ）

| # | 要件 |
| --- | --- |
| S1 | S3 バケットはインターネットに直接公開しない |
| S2 | 他人のファイルは、URL を推測・改ざんしても取得できない |
| S3 | 発行した URL は短時間で失効する |
| S4 | API は有効な JWT を持つリクエストのみ受け付ける |
| S5 | 長期的な AWS 認証情報をブラウザに渡さない |
| S6 | 通信はすべて HTTPS |

### 非機能要件（性能・運用）

| # | 要件 |
| --- | --- |
| P1 | 静的ファイル・コンテンツは CloudFront のエッジから配信する |
| P2 | アップロードの大容量データは Lambda / API Gateway を経由させない |
| O1 | すべてのリソースを CDK で再現可能にし、`cdk destroy` で片付けられる |

---

## 3. アーキテクチャ

```text
                ┌──────────── ① ログイン（Authorization Code + PKCE）────────────┐
                │                                                                 ▼
          Browser (Nuxt 4 SPA)                                        Cognito User Pool
                │                                                     （Managed Login）
                │ ② https://xxxx.cloudfront.net                       └─ ID / Access Token (JWT)
                ▼
           CloudFront ──┬─ /*        → S3 frontend bucket   [OAC]
                        ├─ /api/*    → API Gateway (HTTP API)
                        │                ├─ JWT Authorizer（Cognito）
                        │                └─ Lambda（署名付きURLの発行・一覧取得）
                        └─ /files/*  → S3 content bucket    [OAC + 署名付きURL必須]
                │
                │ ③ アップロード：Lambda が発行した S3 署名付きURL へブラウザから直接 PUT
                ▼
           S3 content bucket（パブリックアクセス完全ブロック）
```

### CloudFront のビヘイビア設計

| パスパターン | オリジン | キャッシュ | アクセス制御 |
| --- | --- | --- | --- |
| `/api/*` | API Gateway | 無効（CachingDisabled） | Authorization ヘッダーをオリジンへ転送 → JWT Authorizer |
| `/files/*` | S3 content bucket | 有効 | OAC + Trusted Key Group（署名付きURL必須） |
| `/*`（デフォルト） | S3 frontend bucket | 有効（index.html は短め） | OAC |

### S3 のキー設計

```text
content bucket
└── files/
    └── {Cognito の sub}/        ← ユーザーごとのプレフィックス
        └── {uuid}/{元のファイル名}
```

- `sub` は **JWT から Lambda が取り出す**。クライアントからキーを受け取らない
- CloudFront の `/files/*` とキーのプレフィックスを揃え、オリジンパスの変換を不要にする

---

## 4. 処理フロー

### 4-1. ログイン（Phase 2）

```text
Browser                         Cognito (Managed Login)
  │ code_verifier を生成し、
  │ code_challenge = BASE64URL(SHA256(code_verifier))
  │── /oauth2/authorize?response_type=code&code_challenge=... ──►│
  │◄──────────── ログイン画面 → 認証成功 → redirect_uri?code=xxx ──│
  │── /oauth2/token（code + code_verifier）─────────────────────►│
  │◄──────────── id_token / access_token / refresh_token ─────────│
```

### 4-2. アップロード（Phase 3）

```text
Browser                 CloudFront / API GW / Lambda                 S3
  │ POST /api/uploads            │                                    │
  │ Authorization: Bearer <JWT>  │                                    │
  │ {fileName, contentType, size}│                                    │
  │─────────────────────────────►│ JWT 検証（Authorizer）              │
  │                              │ key = files/{sub}/{uuid}/{name}     │
  │                              │ 署名付きURL を生成（有効期限 5分）     │
  │◄──── { uploadUrl, key } ─────│ ※ S3 への通信は発生しない（ローカル計算）│
  │                                                                    │
  │── PUT uploadUrl（ファイル本体）──────────────────────────────────────►│
  │◄──────────────────────────────────────────────────────── 200 OK ───│
```

### 4-3. ダウンロード（Phase 4）

```text
Browser                 CloudFront / API GW / Lambda          CloudFront Edge → S3
  │ GET /api/files/{id}/url      │                                    │
  │─────────────────────────────►│ 所有者チェック（key が files/{sub}/ 配下か）│
  │                              │ CloudFront 署名付きURL を生成（秘密鍵で署名）│
  │◄──── { downloadUrl } ────────│                                    │
  │── GET /files/...?Expires=...&Signature=...&Key-Pair-Id=... ───────►│ 公開鍵で署名検証
  │◄──────────────────────────────────────── ファイル（キャッシュ）─────│ → OAC で S3 取得
```

---

## 5. 脅威と対策

| 脅威 | 例 | 対策 | Phase |
| --- | --- | --- | --- |
| バケットの直接公開 | S3 URL を直接叩かれる | Block Public Access、OAC + バケットポリシー（`AWS:SourceArn` で自ディストリビューションに限定） | 1 |
| 盗聴 | HTTP での通信 | CloudFront で HTTPS リダイレクト、S3 バケットポリシーで `aws:SecureTransport` 強制 | 1 |
| XSS / クリックジャッキング | 悪意あるスクリプトの実行 | Response Headers Policy（CSP / X-Frame-Options / HSTS 等） | 1 |
| トークンの盗用 | 認可コードの横取り | Authorization Code + PKCE、クライアントシークレットなし | 2 |
| 未認証 API 呼び出し | トークンなしで API を叩く | API Gateway JWT Authorizer（issuer / audience 検証） | 3 |
| IDOR（他人のリソース参照） | `fileId` を他人のものに書き換え | キーは JWT の `sub` からサーバー側で組み立てる。所有者チェック | 3, 4 |
| 署名付きURLの悪用 | URL が漏れて第三者に使われる | 短い有効期限、Content-Type 固定、サイズ制限 | 3, 4 |
| URL 改ざん | 署名付きURL のパスを書き換え | 署名対象にパスが含まれるため検証失敗（403） | 5 で検証 |
| 秘密鍵の漏えい | CloudFront 署名鍵の流出 | Secrets Manager で管理、Git に含めない、キーローテーション手順 | 4 |

---

## 6. 設計判断（ADR）

### ADR-01：アップロードは「S3 署名付きURL への直接 PUT」

| 案 | 評価 |
| --- | --- |
| Lambda 経由でアップロード | API Gateway のペイロード上限（10MB）・Lambda の実行時間 / コストの問題 |
| **署名付きURL で S3 に直接 PUT** | ✅ 大容量データがアプリを経由しない。権限は「このキーに・この期限まで・PUT だけ」に絞れる |
| Cognito Identity Pool で一時認証情報を渡す | ブラウザに AWS 認証情報を渡すことになり、IAM ポリシー設計が複雑 |

> PUT と POST（Presigned POST）の違いは Phase 3 で比較する。POST はポリシーで `content-length-range` を強制できる

### ADR-02：ダウンロードは「CloudFront 署名付きURL」（S3 署名付きURL と比較）

| 案 | 評価 |
| --- | --- |
| S3 署名付きURL（GET） | 実装は簡単だが、毎回オリジン（S3）から配信されキャッシュが効かない。S3 のドメインが露出する |
| **CloudFront 署名付きURL** | ✅ エッジキャッシュが効く。S3 は OAC 経由でしかアクセスできない状態を保てる |
| CloudFront 署名付きCookie | 複数ファイルをまとめて許可するのに向く（動画の HLS など）。Phase 4 で比較 |

### ADR-03：API は CloudFront 経由（同一オリジン）

- SPA と API を同じ `xxxx.cloudfront.net` 配下にすることで **API の CORS が不要** になる
- ただし S3 への直接 PUT は別オリジンなので、**content bucket の CORS 設定は必要**（Phase 3 で学ぶ）

### ADR-04：認証は Managed Login + Authorization Code + PKCE

- 認証画面を自前実装しないことで、パスワードの取り扱いを Cognito に任せる
- SPA はクライアントシークレットを安全に保持できない（パブリッククライアント）ため PKCE を使う
- 学習のため、ライブラリに頼りすぎず PKCE の処理を自分で書いて仕組みを確認する

### ADR-05：IaC は AWS CDK（TypeScript）

- フロント・Lambda・インフラを同じ言語（TypeScript）で書ける
- L2 Construct（`Distribution` / `S3BucketOrigin.withOriginAccessControl` など）でベストプラクティスを素早く適用しつつ、`cdk synth` で生成される CloudFormation を読んで中身を理解する

### ADR-06：フロントは Nuxt 4（SPA モード）、API は Lambda

**方針：本題以外の構築コストは最小化しつつ、変更コストが小さい部分は業務の技術スタックに合わせる**

| 層 | 案 | 評価 |
| --- | --- | --- |
| フロント | React + Vite | 軽量だが業務では使っていない |
| フロント | **Nuxt 4（SPA モード）** | ✅ 業務の技術に合わせられる。`ssr: false` + `nuxt generate` で静的ファイルを出力すれば S3 + CloudFront で配信でき、インフラは React の場合と同じ |
| フロント | Nuxt 4（SSR） | Node.js サーバー（Lambda / ECS）が必要になり、本題と無関係な構築が増える |
| API | Rails on ECS Fargate + ALB | 業務の技術に合うが、ECS / ALB / VPC / コンテナビルドの構築と月数千円のコストが発生 |
| API | **API Gateway + Lambda（TypeScript）** | ✅ サーバーレスで構築・コストが最小。JWT Authorizer で認証をマネージドに任せられる |

- 本題のロジック（JWT の `sub` で所有者を特定し、SDK で署名付きURL を作る）は言語に依存しない
- そのため任意の **Phase 6** で、Rails（API モード）をローカルで動かして同じ処理を実装し、Lambda 版と比較する

---

## 7. 3つのサービスの役割整理

| | Cognito | S3 署名付きURL | CloudFront 署名付きURL |
| --- | --- | --- | --- |
| 答える問い | 「あなたは誰？」 | 「この操作をしていい？」 | 「このコンテンツを見ていい？」 |
| 発行者 | Cognito | IAM 権限を持つ Lambda | 秘密鍵を持つ Lambda |
| 検証者 | API Gateway（JWT 署名を JWKS で検証） | S3（SigV4） | CloudFront エッジ（公開鍵） |
| 署名方式 | RS256（JWT・公開鍵暗号） | HMAC-SHA256（SigV4・共通鍵的な派生キー） | RSA 鍵ペア（公開鍵暗号）※詳細は Phase 4 |
| 有効期限 | 1時間（Access Token 既定） | 最大 7日（今回は 5分） | 任意（今回は 5分） |

---

## 8. コスト見積もり

学習用途の少量アクセスであれば、ほぼ無料枠内に収まる想定

| サービス | 目安 |
| --- | --- |
| CloudFront | 無料枠（1TB 転送 / 1,000万リクエスト / 月）内 |
| S3 | 数 MB 程度 → ほぼ 0 円 |
| Cognito | Lite / Essentials の無料枠（MAU 1万）内 |
| API Gateway / Lambda | 無料枠内 |
| Secrets Manager | 1シークレット $0.40 / 月 |
| （任意）WAF | Web ACL $5 / 月〜 → Phase 5 で検証後すぐ削除 |

> 学習が終わったら `cdk destroy` で削除する

---

## 9. 各 Phase で答えられるようになりたい問い

### Phase 1：CloudFront + S3（+ Nuxt 4 の基礎）

- Nuxt の SPA モード / SSR / 静的生成（SSG）は何が違い、今回なぜ SPA モードを選ぶ？

- OAI と OAC は何が違う？なぜ OAC が推奨されている？
- バケットポリシーの `AWS:SourceArn` 条件は何を防いでいる？
- キャッシュキーとは？ Cache Policy と Origin Request Policy の違いは？
- SPA で `/about` をリロードすると 403 になるのはなぜ？どう解決する？
- `index.html` とハッシュ付き JS ファイルで、キャッシュ戦略を変えるべき理由は？

### Phase 2：Cognito

- User Pool と Identity Pool の違いは？
- ID Token と Access Token、どちらを API に送るべき？
- PKCE がないと何が起きる？
- JWT の署名はどうやって検証される？（JWKS とは？）

### Phase 3：S3 署名付きURL

- 署名付きURL を発行するとき、S3 に通信は発生する？
- 署名付きURL の権限は誰の権限？（発行者の IAM 権限が消えたら？）
- 有効期限の上限は？ IAM ロールの一時認証情報で署名した場合は？
- PUT と POST の違いは？ ファイルサイズを強制するには？

### Phase 4：CloudFront 署名付きURL

- S3 署名付きURL と CloudFront 署名付きURL、どちらをいつ使う？
- Canned Policy と Custom Policy の違いは？
- 署名付きURL と署名付きCookie の使い分けは？
- Trusted Key Group と（旧）Trusted Signer の違いは？

### Phase 5：検証・強化

- 期限切れ / 改ざん / 他人のファイルへのアクセスは、それぞれどのレイヤーで何のエラーになる？
- 署名付きURL がキャッシュされているとき、失効はどう扱われる？

### Phase 6（任意）：Rails 版 API

- Rails で JWT を検証するとき、JWKS の取得とキャッシュはどう実装する？
- `aws-sdk-s3` の `presigned_url` と JS SDK の `getSignedUrl` で、生成される URL に違いはある？
- API Gateway の JWT Authorizer に任せていた検証を自前で書くと、何に気をつける必要がある？
