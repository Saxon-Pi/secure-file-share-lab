<!-- omit in toc -->
# Secure File Share Lab

**Amazon Cognito × S3 署名付きURL × Amazon CloudFront** を組み合わせて  
「ログインしたユーザーだけが、自分のファイルをアップロード・閲覧できる」ファイル共有アプリを構築しながら、  
Web のセキュリティと CDN の仕組みを手を動かして学ぶためのオリジナルハンズオン

---

<!-- omit in toc -->
## 目次

- [目的](#目的)
- [アーキテクチャ](#アーキテクチャ)
- [技術スタック](#技術スタック)
- [学習の進め方](#学習の進め方)
- [ロードマップ](#ロードマップ)
- [ディレクトリ構成](#ディレクトリ構成)
- [Documents](#documents)

---

## 目的

- **Cognito**：認証（AuthN）と認可（AuthZ）の違い、OAuth 2.0 / OIDC（Authorization Code + PKCE）、JWT の中身と検証方法を理解する
- **S3 署名付きURL**：SigV4 の署名の仕組み、有効期限・権限の境界、PUT と POST（ポリシー条件）の違いを理解する
- **CloudFront**：CDN のキャッシュの仕組み、OAC によるオリジン保護、署名付きURL / 署名付きCookie、セキュリティヘッダーを理解する
- 上記をすべて **AWS CDK（TypeScript）** で IaC 化し、設計判断と学びをドキュメントに残す
- 「攻撃者の視点」で URL の改ざん・期限切れ・他人のファイルへのアクセスを試し、防御が効いていることを検証する

---

## アーキテクチャ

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

詳細は [00_overview_design.md](docs/00_overview_design.md) を参照

---

## 技術スタック

| 分類 | 技術 |
| --- | --- |
| IaC | AWS CDK v2（TypeScript） |
| フロントエンド | Nuxt 4（SPA モード / TypeScript） |
| 認証 | Amazon Cognito User Pool（Managed Login / OAuth 2.0 + PKCE） |
| API | Amazon API Gateway（HTTP API）+ AWS Lambda（Node.js / TypeScript） |
| ストレージ | Amazon S3 |
| CDN | Amazon CloudFront（OAC / 署名付きURL / Response Headers Policy） |
| リージョン | ap-northeast-1（CloudFront はグローバル） |

### 技術選定の方針

- **本題（Cognito / 署名付きURL / CloudFront）以外の構築コストは最小化する**
- **フロントエンドは業務で使われている技術（Nuxt）に合わせる**：React → Nuxt に変えても追加のインフラ・コストは発生しないため
- **API は Rails ではなく Lambda**：Rails を AWS で動かすには ECS / ALB / VPC など本題と無関係な構築とコストが必要になるため。本題のロジック（JWT からのユーザー特定・署名付きURL の発行）は言語に依存しないので、任意の Phase 6 で Rails 版を書いて比較する
- **IaC・Lambda・フロントを TypeScript で統一**し、言語の切り替えコストを下げる

---

## 学習の進め方

「生成されたコードを動かして終わり」にせず、**理解を固めながら進める**ことを最優先にする

各 Phase は次のサイクルで進め、`docs/<nn>_<topic>.md` に記録する

| # | ステップ | 内容 |
| --- | --- | --- |
| 1 | ゴールと問い | この Phase で答えられるようになりたい問いを先に立てる |
| 2 | 仕組みの解説 | 図・プロトコル・HTTP リクエストのレベルで動きを理解する |
| 3 | 実装 | ひな形は用意しつつ、**本質的な部分（`TODO` の箇所）は自分で書く** |
| 4 | 実験・観察 | DevTools / curl / `cdk synth` の出力 / AWS コンソールで実際の挙動を確かめる。わざと壊して失敗パターンも見る |
| 5 | 理解度チェック | 問いに**自分の言葉で**回答し、レビューを受ける |
| 6 | 学んだこと・ハマったこと | 気づき・つまずき・参考資料を残す |

コードを読む・書くときのルール

- 1行でも「なぜこう書くのか」説明できない箇所は、その場で質問して解消する
- CDK は `cdk synth` で生成される CloudFormation も読み、L2 Construct が裏で何を作っているかを確認する
- 公式ドキュメントへのリンクを docs に残す

---

## ロードマップ

| Phase | テーマ | 主な学習ポイント | Status |
| --- | --- | --- | --- |
| 0 | 全体設計 | 要件・脅威・アーキテクチャ・設計判断 | ✅ |
| 1 | CloudFront + S3 で SPA 配信 | CDK 入門、Nuxt 4 の基礎（SPA モード / 静的生成）、OAC、キャッシュポリシー、SPA ルーティング、セキュリティヘッダー | ⬜ |
| 2 | Cognito 認証 | User Pool / App Client、Managed Login、Authorization Code + PKCE、JWT の構造 | ⬜ |
| 3 | API + S3 署名付きURLでアップロード | API Gateway JWT Authorizer、Lambda の基礎、SigV4、署名付きURL の権限と有効期限、CORS | ⬜ |
| 4 | CloudFront 署名付きURLでダウンロード | Trusted Key Group、署名付きURL vs Cookie、S3 署名付きURL との比較 | ⬜ |
| 5 | 攻撃して検証・セキュリティ強化 | 改ざん / 期限切れ / IDOR の検証、ログ、（任意）WAF・独自ドメイン | ⬜ |
| 6 | （任意）API を Rails で書き直して比較 | Rails（API モード）をローカルで動かし、`aws-sdk-s3` / `Aws::CloudFront::UrlSigner` / JWT 検証を実装して Lambda 版と比較 | ⬜ |

各 Phase は `feature/<n>-<topic>` ブランチで作業し、`main` へマージする

---

## ディレクトリ構成

```text
secure-file-share-lab/
├── README.md
├── docs/            # Phase ごとの設計・学習記録
│   └── images/
├── infra/           # AWS CDK アプリ（Phase 1〜）
│   ├── bin/
│   ├── lib/
│   └── lambda/
└── frontend/        # Nuxt 4（Phase 1〜）
```

---

## Documents

- [00. 全体設計](docs/00_overview_design.md)
- [01. CloudFront + S3 で SPA を配信する](docs/01_cloudfront_s3.md)
