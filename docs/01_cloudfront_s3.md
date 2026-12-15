<!-- omit in toc -->
# 01. CloudFront + S3 で SPA を配信する

<!-- omit in toc -->
## 目次

- [1. ゴールと問い](#1-ゴールと問い)
- [2. 仕組みの解説](#2-仕組みの解説)
- [3. 実装](#3-実装)
- [4. 実験・観察](#4-実験観察)
- [5. 理解度チェック](#5-理解度チェック)
- [6. 学んだこと・ハマったこと](#6-学んだことハマったこと)
- [参考資料](#参考資料)

---

## 1. ゴールと問い

### ゴール

- Nuxt 4（SPA モード）で作った画面を、**パブリックアクセスを完全にブロックした S3** から **CloudFront（OAC）経由で** 配信する
- すべて CDK（TypeScript）で構築し、`cdk synth` の出力から中身を理解する

### 問い

- [x] S3 をパブリックアクセス完全ブロックにしたまま、CloudFront からだけ配信できるのはなぜ？
- [x] バケットポリシーの `AWS:SourceArn` 条件は何を防いでいる？
- [x] SigV4 とは何か？暗号化なのか？
- [ ] OAI と OAC は何が違う？なぜ OAC が推奨されている？
- [ ] キャッシュキーとは？ Cache Policy と Origin Request Policy の違いは？
- [ ] SPA で `/about` をリロードすると 403 になるのはなぜ？どう解決する？
- [ ] `index.html` とハッシュ付き JS ファイルで、キャッシュ戦略を変えるべき理由は？
- [ ] Nuxt の SPA モード / SSR / 静的生成（SSG）は何が違い、今回なぜ SPA モードを選ぶ？

---

## 2. 仕組みの解説

### 2-1. OAC（Origin Access Control）

```text
Browser ──HTTPS（ACM 証明書）──► CloudFront ──SigV4 で署名したリクエスト──► S3（Block Public Access）
         ↑ ブラウザが「サーバーが本物か」              ↑ S3 が署名を検証し、
           を確認するための TLS                         「cloudfront.amazonaws.com が、
                                                         この Distribution のために送ってきた」と判定
                                                         → バケットポリシーで許可されていれば応答
```

- CloudFront には IAM ロールのような「実行ロール」はない。**許可は S3 側のバケットポリシー（リソースベースポリシー）だけ**で行う
- CloudFront は、オリジン（S3）へのリクエストごとに **SigV4 で署名** する
- S3 は署名を検証して、呼び出し元のサービス（`cloudfront.amazonaws.com`）と、元になったディストリビューション（`AWS:SourceArn`）を判定する
- アクセス元の判定に **ACM（TLS 証明書）や IP アドレスは使わない**
  - ACM は Browser ↔ CloudFront 間で「サーバーが本物か」を証明するもの
  - CloudFront の IP は全 AWS 利用者で共有しているため、IP では判定できない

```json
{
  "Effect": "Allow",
  "Principal": { "Service": "cloudfront.amazonaws.com" },
  "Action": "s3:GetObject",
  "Resource": "arn:aws:s3:::my-frontend-bucket/*",
  "Condition": {
    "StringEquals": { "AWS:SourceArn": "arn:aws:cloudfront::123456789012:distribution/EXXXXXXX" }
  }
}
```

#### なぜ Block Public Access と両立できるのか

- Block Public Access が止めるのは `"Principal": "*"` のような **「誰でも OK」なポリシー**
- 特定のサービスプリンシパル + `SourceArn` で絞ったポリシーは「パブリック」と判定されないため有効

### 2-2. Confused Deputy（混乱した代理人）問題と `AWS:SourceArn`

`Condition` がないと、**他人の AWS アカウントで作られたディストリビューション** からも、自分のバケットを読めてしまう

```text
攻撃者のアカウント
  └─ Distribution（オリジン = 自分のバケット、OAC 有効）
        │ SigV4 署名（署名者は「cloudfront.amazonaws.com」で、自分の Distribution と区別がつかない）
        ▼
自分の S3 バケット：Principal が cloudfront.amazonaws.com なので許可してしまう
```

- CloudFront という **権限を持った代理人（deputy）** が、別の利用者に騙されて（混乱させられて）権限を使ってしまう問題
- `AWS:SourceArn` に **自分のディストリビューションの ARN（アカウント ID を含む）** を指定し、「誰のために動いている代理人か」まで縛ることで防ぐ
- サービスプリンシパルに許可を出すときは、`aws:SourceArn` / `aws:SourceAccount` を付けるのが AWS 全体の定石

### 2-3. ディストリビューションとは

- CloudFront のエッジサーバー群は **全利用者で共有** している
- ディストリビューションは、その上で動く **「自分専用の設定のまとまり」**（オリジン、ビヘイビア、キャッシュ設定、証明書、`xxxx.cloudfront.net` のドメインなど）
- ディストリビューション ID / ARN は、その設定を一意に識別する ID。ARN にはアカウント ID も含まれる

```text
CloudFront エッジ（全利用者で共有するサーバー群）
 ├─ Distribution E111…（自分）  : d111.cloudfront.net → 自分の S3
 ├─ Distribution E222…（他人A）: d222.cloudfront.net → A の ALB
 └─ Distribution E333…（他人B）: d333.cloudfront.net → B の S3
```

### 2-4. SigV4（Signature Version 4）

**暗号化ではなく「署名」**。リクエストの中身は隠さない（隠すのは TLS / HTTPS の役目）

| 目的 | 仕組み |
| --- | --- |
| 誰が送ったか（認証） | シークレットアクセスキーを知っている人しか正しい署名を作れない |
| 改ざんされていないか（完全性） | メソッド・パス・クエリ・ヘッダー・ボディのハッシュを署名対象に含める |
| 使い回し防止 | 署名にタイムスタンプを含め、一定時間（約15分）を過ぎたら無効 |

**公開鍵暗号ではなく、HMAC-SHA256（共通鍵方式）**

```text
① 正規化リクエスト（Canonical Request）
   GET\n/index.html\n\nhost:...\nx-amz-date:...\n\nhost;x-amz-date\n<ボディの SHA256>
          │ SHA256
          ▼
② 署名対象文字列（String to Sign）
   AWS4-HMAC-SHA256\n<日時>\n<日付>/<リージョン>/<サービス>/aws4_request\n<①のハッシュ>

③ 署名キーの導出（シークレットキーそのものは送らない・使い回さない）
   kDate    = HMAC("AWS4" + SecretKey, 日付)
   kRegion  = HMAC(kDate,    リージョン)
   kService = HMAC(kRegion,  サービス)
   kSigning = HMAC(kService, "aws4_request")

④ 署名 = HEX(HMAC(kSigning, ②))
   → Authorization ヘッダー（または URL のクエリ）に付けて送る

AWS 側：同じシークレットを知っているので、同じ手順で署名を再計算して一致を確認する
```

- 送信者と検証者（AWS）が **同じシークレットを共有** しているから HMAC で成り立つ
- OAC の場合、署名に使う認証情報は CloudFront サービス自身のもの（AWS が管理しており、利用者は触らない）
- 署名キーが「日付・リージョン・サービス」ごとに派生するので、万一漏れても影響範囲が限定される

#### 3つの署名方式の比較（今後の Phase への伏線）

| | SigV4（OAC / S3 署名付きURL） | JWT（Cognito） | CloudFront 署名付きURL |
| --- | --- | --- | --- |
| 方式 | HMAC-SHA256（共通鍵） | RS256（公開鍵） | RSA（公開鍵） |
| 署名する人 | AWS の認証情報を持つ人 | Cognito | 自分（秘密鍵を持つ Lambda） |
| 検証する人 | AWS | 誰でも（JWKS の公開鍵で検証） | 世界中の CloudFront エッジ |
| 公開鍵を使う理由 | ― | 検証者（API など）に秘密を渡したくない | AWS に秘密鍵を渡さずに、全エッジで検証させたい |

> **ポイント**：署名者と検証者が「同じ組織の中」なら共通鍵（HMAC）で足りる。
> **検証者が多数・外部にいて秘密を渡したくない** ときに公開鍵暗号を使う

---

## 3. 実装

（これから）

---

## 4. 実験・観察

（これから）

---

## 5. 理解度チェック

### Q1. S3 をパブリックアクセス完全ブロックにしたまま、CloudFront からだけ配信できるのはなぜ？誰が・何を使って「CloudFront からのアクセスだ」と見分けている？

**自分の回答（初回）**

- S3 のバケットポリシーで CloudFront のアクセスを許可している
- CloudFront の IAM ロールで S3 へのアクセス権限を持っている（どちらか、または両方？）
- 見分け方は ACM の証明書や IP アドレス？
- S3 から CloudFront がファイルを取りにいき、クライアントは CloudFront から受け取るので、間接的に S3 のファイルにアクセスできる

**レビュー**

- ⭕ バケットポリシーで許可 → これが本体
- ❌ CloudFront に IAM ロールはない。許可はバケットポリシーのみ
- ❌ ACM や IP ではなく、**SigV4 署名 + `AWS:SourceArn`** で判定する
- ⭕ 間接アクセスの理解は正しい（S3 の URL に直接アクセスすると 403）

### Q2. バケットポリシーから `Condition`（AWS:SourceArn）を消すと何が起きる？

**自分の回答**

- 他の CloudFront 利用者のディストリビューションからも S3 にアクセスできてしまう

**レビュー**

- ⭕ 正解。これは **Confused Deputy 問題** と呼ばれる（2-2 参照）

### Q3. SigV4 は暗号化の方式？署名の検証に公開鍵を使っている？

**レビュー**

- 暗号化ではなく **署名**（認証・改ざん検知・使い回し防止）。中身を隠すのは TLS
- 公開鍵ではなく **HMAC-SHA256（共通鍵）**。AWS 側も同じシークレットで再計算して照合する（2-4 参照）

---

## 6. 学んだこと・ハマったこと

- 「アクセスを許可する仕組み（認可）」と「通信を守る仕組み（TLS）」は別物。ACM は後者
- サービスに権限を渡すときは「どのサービスか」だけでなく「誰のために動いているか（SourceArn）」まで縛る
- 署名 ≠ 暗号化。署名は「誰が・改ざんされていないか」を保証するもので、中身は隠さない
  - 役割分担：**TLS = 盗み見を防ぐ（機密性）** / **署名 = 送り主の確認・改ざん検知（認証・完全性）**
  - CloudFront と S3 はどちらも AWS の内側にいるので、共通鍵（HMAC）でも安全に秘密を共有できる

### ハマったこと：`cdk bootstrap` で社内の AWS イベント通知が発火した

#### 事象

`cdk bootstrap` 実行後、社内の AWS イベント通知（Slack）に次の通知が届いた

```text
イベント：<IAM ユーザー> -> undefined policy: arn:aws:iam::aws:policy/AdministratorAccess を追加しました
リージョン：us-east-1
```

#### 調査（CloudTrail）

```bash
aws cloudtrail lookup-events --region us-east-1 \
  --lookup-attributes AttributeKey=EventName,AttributeValue=AttachRolePolicy \
  --start-time <開始時刻> --end-time <終了時刻> \
  --query 'Events[].CloudTrailEvent' --output text \
  | jq '{time: .eventTime, user: .userIdentity.userName, invokedBy: .userIdentity.invokedBy, sourceIP: .sourceIPAddress, role: .requestParameters.roleName, policy: .requestParameters.policyArn}'
```

| ロール | 付与されたポリシー | 用途 |
| --- | --- | --- |
| `cdk-hnb659fds-cfn-exec-role-<account>-<region>` | `AdministratorAccess` | CloudFormation が実際にリソースを作るときに使うロール |
| `cdk-hnb659fds-deploy-role-<account>-<region>` | `AWSCloudFormationReadOnlyAccess`（+ インラインポリシー） | `cdk deploy` がチェンジセットを作成・実行するときに引き受けるロール |
| `cdk-hnb659fds-lookup-role-<account>-<region>` | `ReadOnlyAccess` | `Vpc.fromLookup()` などで既存リソースを参照するときのロール |

（このほか、アセットをアップロードする `file-publishing-role` / `image-publishing-role` も作られる）

#### 原因

- `cdk bootstrap` が作る **CloudFormation 実行ロール** に、デフォルトで `AdministratorAccess` がアタッチされる
- 監視ルールが「AdministratorAccess のアタッチ」を検知して通知した（正常動作）

#### CloudTrail の読み方で学んだこと

- `userIdentity.userName` は自分だが、`invokedBy` / `sourceIPAddress` が `cloudformation.amazonaws.com`
  → **CloudFormation にサービスロールを渡していない場合、CloudFormation は実行ユーザーの権限で IAM API を呼ぶ**ため、自分の名前で記録される
- IAM は **グローバルサービス** なので、作業リージョン（ap-northeast-1）に関係なくイベントは **us-east-1** に記録される
- 通知の付与先が `undefined` だったのは、付与先が IAM ユーザーではなく **ロール**（`requestParameters.roleName`）だったため、通知側が `userName` を取り出せなかったと考えられる
- `cdk bootstrap` の 2 回目の実行は `(no changes)`。通知は 1 回目の実行によるもの

#### 対策・今後

- 監視している人へ「自分の bootstrap によるもの」と共有する
- 本来は `--cloudformation-execution-policies` で実行ロールの権限を必要最小限に絞るべき（最小権限の原則）
  - 学習用アカウントでは AdministratorAccess のままとし、業務アカウントで使う場合は絞る
- **業務用アカウントに学習用リソースを作るのは NG** と判断し、作成したものを削除した（下記）
- 学習は個人の AWS アカウントで行い、CDK 側にデプロイ先アカウントのチェックを入れて再発を防ぐ

#### 後片付け（bootstrap の削除手順）

`CDKToolkit` スタックはアカウント × リージョンで 1 つの **共有リソース**。削除前に「自分が新規作成したものか」を必ず確認する

```bash
# ① 自分が作成したものか確認（作成日時と CloudTrail の作成者）
aws cloudformation describe-stacks --stack-name CDKToolkit --region ap-northeast-1 \
  --query 'Stacks[0].{Created:CreationTime,Updated:LastUpdatedTime,Status:StackStatus}'
aws cloudtrail lookup-events --region ap-northeast-1 \
  --lookup-attributes AttributeKey=ResourceName,AttributeValue=CDKToolkit \
  --start-time <開始時刻> --query 'Events[].[EventTime,EventName,Username]' --output table

# ② スタック削除
aws cloudformation delete-stack --stack-name CDKToolkit --region ap-northeast-1
aws cloudformation wait stack-delete-complete --stack-name CDKToolkit --region ap-northeast-1

# ③ Retain で残る S3 バケットを確認して削除（バージョニング有効なので旧バージョンも確認）
B=cdk-hnb659fds-assets-<account>-ap-northeast-1
aws s3api list-object-versions --bucket $B --query '{Versions: Versions[].Key, DeleteMarkers: DeleteMarkers[].Key}'
aws s3 rb s3://$B
```

学んだこと

- CDK はスタックを直接作らず、**チェンジセットを作成 → 実行** する（CloudTrail には `CreateChangeSet` / `ExecuteChangeSet` が記録される）
- bootstrap のステージングバケットは `DeletionPolicy: Retain` のため、スタックを消しても残る
- バージョニング有効なバケットは、旧バージョン・削除マーカーが残っていると `rb` できない
- `aws s3 ls` に表示される日時は厳密な作成時刻とは限らない

---

## 参考資料

- [Restrict access to an Amazon S3 origin（OAC）- Amazon CloudFront Developer Guide](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html)
- [The confused deputy problem - IAM User Guide](https://docs.aws.amazon.com/IAM/latest/UserGuide/confused-deputy.html)
- [AWS Signature Version 4 for API requests - IAM User Guide](https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv.html)
- [Blocking public access to your Amazon S3 storage](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html)
- [AWS CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html)
- [Customize AWS CDK bootstrapping（execution policies）](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping-customizing.html)
