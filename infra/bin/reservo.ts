import { App, Tags } from "aws-cdk-lib";
import { ApiStack } from "../lib/api-stack.js";
import { DataStack } from "../lib/data-stack.js";

const app = new App();
const stage = String(app.node.tryGetContext("stage") ?? "dev");
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? "ap-northeast-1",
};

const data = new DataStack(app, `Reservo-${stage}-Data`, { env, stage });
new ApiStack(app, `Reservo-${stage}-Api`, { env, stage, data });

Tags.of(app).add("project", "reservo");
Tags.of(app).add("stage", stage);
