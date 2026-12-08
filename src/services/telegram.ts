import { prisma } from "../db";

const token = () => process.env.TELEGRAM_BOT_TOKEN;
export const telegramEnabled = () => Boolean(token());
const url = (method: string) => `https://api.telegram.org/bot${token()}/${method}`;

export async function sendTelegram(chatId: string, text: string) {
  const res = await fetch(url("sendMessage"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  if (!res.ok) throw new Error(`Telegram error ${res.status}`);
}

export type DeliverResult = "sent" | "no_chat" | "disabled" | "failed";

export async function deliverReminder(id: string): Promise<DeliverResult> {
  if (!telegramEnabled()) return "disabled";
  const r = await prisma.reminder.findUnique({
    where: { id },
    include: { vehicle: { include: { customer: true } }, garage: true },
  });
  if (!r) return "failed";
  const chat = r.vehicle.customer.telegramChatId;
  if (!chat) return "no_chat";

  const text =
    `Hello ${r.vehicle.customer.name}, this is ${r.garage.name}. ` +
    `Your ${r.vehicle.make ?? "vehicle"} (${r.vehicle.plate}) is due for: ${r.reason}. ` +
    `Please call us to book a visit.`;
  try {
    await sendTelegram(chat, text);
    await prisma.reminder.update({ where: { id }, data: { status: "SENT", sentAt: new Date() } });
    return "sent";
  } catch (e: any) {
    console.error("Reminder send failed:", e.message);
    await prisma.reminder.update({ where: { id }, data: { status: "FAILED" } });
    return "failed";
  }
}

// Customers link themselves by sending their phone number to the bot
async function handleMessage(chatId: string, text: string) {
  const digits = text.replace(/\D/g, "");
  if (text.startsWith("/start") || digits.length < 9) {
    await sendTelegram(chatId, "Welcome! Send the phone number you gave your garage (for example 0911234567) to receive service reminders here.");
    return;
  }
  const last9 = digits.slice(-9);
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM "Customer" WHERE regexp_replace(phone, '[^0-9]', '', 'g') LIKE ${"%" + last9}`;
  if (rows.length === 0) {
    await sendTelegram(chatId, "We could not find that number. Please check it or ask your garage to confirm the number they have.");
    return;
  }
  await prisma.customer.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { telegramChatId: chatId } });
  await sendTelegram(chatId, "Done! You will now receive your service reminders here.");
}

export async function startBot() {
  if (!telegramEnabled()) {
    console.log("Telegram bot disabled (set TELEGRAM_BOT_TOKEN in .env to enable)");
    return;
  }
  console.log("Telegram bot polling started");
  let offset = 0;
  for (;;) {
    try {
      const res = await fetch(url("getUpdates") + `?timeout=30&offset=${offset}`);
      const data: any = await res.json();
      if (!data.ok) throw new Error(data.description ?? "Telegram rejected the request");
      for (const u of data.result ?? []) {
        offset = u.update_id + 1;
        const text = u.message?.text;
        const chat = u.message?.chat?.id;
        if (text && chat) await handleMessage(String(chat), text);
      }
    } catch (e: any) {
      console.warn("Telegram poll failed:", e.message);
      await new Promise((r) => setTimeout(r, 15000));
    }
  }
}

// Hourly: send reminders due within 3 days to customers who linked Telegram
export function startScheduler() {
  if (!telegramEnabled()) return;
  const run = async () => {
    try {
      const due = await prisma.reminder.findMany({
        where: {
          status: "PENDING",
          channel: "TELEGRAM",
          dueDate: { lte: new Date(Date.now() + 3 * 86400000) },
          vehicle: { customer: { telegramChatId: { not: null } } },
        },
        take: 50,
      });
      for (const r of due) await deliverReminder(r.id);
    } catch (e: any) {
      console.error("Scheduler error:", e.message);
    }
  };
  setTimeout(run, 15000);
  setInterval(run, 60 * 60 * 1000);
}