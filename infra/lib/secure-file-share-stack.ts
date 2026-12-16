import * as cdk from 'aws-cdk-lib/core';
import { Construct } from 'constructs';

/**
 * Secure File Share Lab のスタック
 * Phase 1 で S3（フロント配信用）と CloudFront をここに定義していく
 */
export class SecureFileShareStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Phase 1：ここにリソースを定義する
  }
}
