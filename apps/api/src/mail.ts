import nodemailer from "nodemailer";
import { env } from "./env";

export const mailer = nodemailer.createTransport({
  host: env.smtpHost,
  port: env.smtpPort,
  secure: false,
});

export async function sendMail(to: string, subject: string, text: string) {
  await mailer.sendMail({ from: env.smtpFrom, to, subject, text });
}
