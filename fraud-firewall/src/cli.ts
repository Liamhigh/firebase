#!/usr/bin/env node
import { loadConfig } from "./core/config.js";
import { FraudFirewall, demoTransactions } from "./pipeline/firewall.js";
import { startServer } from "./api/server.js";
import { ensureVault } from "./storage/vault.js";
import { demoDocuments } from "./forensics/engine.js";
import { createApiKey, isRole, ROLES } from "./api/auth.js";
import { OutboxMailer, SmtpTransport } from "./notifications/smtp.js";

async function main(): Promise<void> {
  const [cmd = "help", ...rest] = process.argv.slice(2);
  const config = loadConfig();
  ensureVault(config);
  const firewall = new FraudFirewall(config);

  switch (cmd) {
    case "serve": {
      startServer(firewall);
      if (config.smtp?.enabled) {
        const outbox = new OutboxMailer(config, new SmtpTransport(config));
        const timer = setInterval(() => {
          void outbox.processOutbox().catch(() => undefined);
        }, 60_000);
        timer.unref();
        void outbox.processOutbox().catch(() => undefined);
        console.log("SMTP outbox enabled — outbound email will be delivered via " + config.smtp.host);
      }
      break;
    }
    case "demo": {
      const txns = demoTransactions();
      console.log(`Running demo with ${txns.length} transactions...`);
      const result = await firewall.monitor(txns);
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case "extract": {
      const seal = rest.includes("--seal");
      const documents = demoDocuments();
      console.log(
        `Extracting evidence from ${documents.length} demo document(s)${seal ? " (sealing findings)" : ""}...`,
      );
      const result = await firewall.extractEvidence({ documents, seal });
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case "credits": {
      if (rest[0] === "add") {
        const amount = Number(rest[1]);
        const paymentRef = rest[2] ?? "MANUAL";
        const ledger = firewall.addSealCredits(amount, paymentRef);
        console.log(JSON.stringify(ledger, null, 2));
      } else {
        console.log(JSON.stringify(firewall.getCredits(), null, 2));
      }
      break;
    }
    case "seal": {
      const [documentReference, title, ...bodyParts] = rest;
      if (!documentReference || !title || bodyParts.length === 0) {
        console.error("Usage: vo-firewall seal <docRef> <title> <body...>");
        process.exit(1);
      }
      const sealed = await firewall.sealDocument({
        documentReference,
        title,
        bodyText: bodyParts.join(" "),
      });
      console.log(JSON.stringify(sealed.seal, null, 2));
      break;
    }
    case "keys": {
      if (rest[0] === "create") {
        const roleArg = rest[rest.indexOf("--role") + 1];
        if (!roleArg || !isRole(roleArg)) {
          console.error(
            `Usage: vo-firewall keys create --role <${ROLES.join("|")}>`,
          );
          process.exit(1);
        }
        const created = createApiKey(config, roleArg);
        console.log(`Created API key (id ${created.id}, role ${created.role}).`);
        console.log(`Key (shown once, store it securely): ${created.key}`);
      } else {
        console.error("Usage: vo-firewall keys create --role <role>");
        process.exit(1);
      }
      break;
    }
    case "help":
    default:
      console.log(`Verum Omnis Guardian Fraud Firewall v${config.constitution_version}

Commands:
  serve                 Start HTTP API (default port ${config.server.port})
  demo                  Run end-to-end fraud detection demo
  extract [--seal]      Run evidence extraction + contradiction demo
  credits               Show seal credit ledger
  credits add <n> <ref> Add seal credits with payment proof
  seal <ref> <title> <body...>
                        Seal an arbitrary document
  keys create --role <role>
                        Create an API key (analyst|lead|counsel|
                        compliance_officer|head); printed once

Env:
  VO_FIREWALL_CONFIG    Path to firewall.json
`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
