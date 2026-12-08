import { SendEmailCommand, SESv2Client } from "@aws-sdk/client-sesv2";

export interface Mail {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/** メールアドレスをログに出すときは伏せる（個人情報） */
export function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 1)}***@${domain}`;
}

/**
 * 送らずにログに出す。検証環境の既定（SESのサンドボックスの制限を避けるため）。
 * 本文にはリンク（トークン入り）が含まれるので、本番では使わない
 */
export class LogMailer implements Mailer {
  async send(mail: Mail): Promise<void> {
    console.info(JSON.stringify({ level: "INFO", message: "mail (log mode)", to: maskEmail(mail.to), subject: mail.subject, text: mail.text }));
    return Promise.resolve();
  }
}

export class SesMailer implements Mailer {
  readonly #client: SESv2Client;

  constructor(
    private readonly from: string,
    client?: SESv2Client,
  ) {
    this.#client = client ?? new SESv2Client({});
  }

  async send(mail: Mail): Promise<void> {
    await this.#client.send(
      new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: [mail.to] },
        Content: {
          Simple: {
            Subject: { Data: mail.subject, Charset: "UTF-8" },
            Body: { Text: { Data: mail.text, Charset: "UTF-8" } },
          },
        },
      }),
    );
  }
}
