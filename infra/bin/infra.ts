#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib/core';
import { SecureFileShareStack } from '../lib/secure-file-share-stack';

// ---------------------------------------------------------------------------
// デプロイ先アカウントの安全装置
//   学習用の個人アカウント以外（業務アカウントなど）へ誤ってデプロイしないためのチェック
//
//   LAB_AWS_ACCOUNT_ID  : デプロイを許可するアカウント ID（mise.local.toml で設定。Git には含めない）
//   CDK_DEFAULT_ACCOUNT : CDK CLI が「いま使っている認証情報」から自動でセットするアカウント ID
// ---------------------------------------------------------------------------

// TODO(1): 2 つの環境変数を読み取り、次のどちらかに当てはまる場合は
//          Error を throw して処理を止める（メッセージには「何が原因か」「どう直すか」を書く）
//            - LAB_AWS_ACCOUNT_ID が設定されていない
//            - CDK_DEFAULT_ACCOUNT が LAB_AWS_ACCOUNT_ID と一致しない

const allowedAccount = process.env.LAB_AWS_ACCOUNT_ID;
const currentAccount = process.env.CDK_DEFAULT_ACCOUNT;

if (allowedAccount == null) {
  throw new Error("アカウントが設定されていません")
}

if (currentAccount !== allowedAccount) {
  throw new Error("現在使用しているアカウントが学習用アカウントではありません")
}

const app = new cdk.App();

new SecureFileShareStack(app, 'SecureFileShareLab', {
  // TODO(2): env に「許可したアカウント ID」と「ap-northeast-1」を指定する
  //          ヒント: env: { account: ..., region: ... }
  env: { account: allowedAccount, region: 'ap-northeast-1' }
});
