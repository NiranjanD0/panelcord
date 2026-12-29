# PanelCord

> A modern, scalable, production-ready Discord bot designed to manage Pterodactyl game servers through Discord.

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![discord.js](https://img.shields.io/badge/discord.js-v14-5865F2.svg)](https://discord.js.org/)
[![Prisma](https://img.shields.io/badge/Prisma-ORM-2D3748.svg)](https://www.prisma.io/)
[![Vitest](https://img.shields.io/badge/tested%20with-vitest-6E9F18.svg)](https://vitest.dev/)

---

## Architecture Overview

PanelCord follows a modular, feature-oriented architecture separating Discord interaction handling from business logic, data access, and future external API integrations:

```
src/
├── commands/         # Slash command definitions (e.g. /ping, /about)
├── events/           # Discord Gateway event handlers (e.g. ready, interactionCreate)
├── interactions/     # Handlers for buttons, modals, and select menus
├── services/         # Core business logic isolated from Discord APIs
├── database/         # Prisma client and database lifecycle utilities
├── config/           # Type-safe environment validation and constants
├── lib/              # Client extensions and command/event loaders
├── types/            # Shared TypeScript interfaces and types
├── utils/            # Shared utilities (structured logger with redaction)
└── index.ts          # Main bot entry point and graceful shutdown
```

_For details on the decision to use modular vanilla `discord.js` over opinionated frameworks like Sapphire, see [ADR 0001](docs/adr/0001-architecture-vanilla-discordjs.md)._

---

## Features (Boilerplate)

- **Discord Gateway Connection**: Built with `discord.js` v14 with gateway intents configured.
- **Modular Loaders**: Dynamic registration of slash commands and gateway event listeners.
- **Core Commands**:
  - `/ping`: Measures roundtrip latency and WebSocket heartbeat.
  - `/about`: Displays bot information, system status, uptime, and versions.
  - `/panel connect`: Securely connects a Pterodactyl panel via a Discord modal dialog.
  - `/panel disconnect [name]`: Disconnects a panel connection with interactive button confirmation.
  - `/panel list`: Lists all connected Pterodactyl panels for the server.
  - `/panel status [name]`: Performs a live connectivity and authentication health-check against the panel.
  - `/panel settings [name]`: Inspects security, encryption, and SSRF configuration for a connected panel.
  - `/server discover [panel]`: Discovers accessible Pterodactyl servers from a connected panel with pagination.
  - `/server list [panel]`: Displays servers currently linked to the Discord server with optional panel filtering.
  - `/server link [panel] [mode]`: Links all accessible or interactively selected servers across pages with confirmation.
  - `/server unlink [server]`: Unlinks a mapped server after explicit confirmation without deleting the Pterodactyl server.
  - `/server info [server]`: Displays server metadata, status, node, configured resource limits, and live metrics.
  - `/server status [server]`: Displays live operational state, suspension, installation/transfer status, and uptime snapshot.
  - `/server resources [server]`: Displays CPU, memory, disk, cumulative network RX/TX counters, uptime, and limits.
  - `/server start [server]`: Submits a start power signal with state eligibility verification.
  - `/server stop [server]`: Requests graceful shutdown without escalating to forceful kill.
  - `/server restart [server]`: Submits a single restart power signal directly.
  - `/server kill [server]`: Forcefully terminates an unresponsive server after explicit button confirmation.
  - `/permissions setup|grant|revoke|list|check|reset`: Configures guild RBAC roles (`ADMIN`, `OPERATOR`, `VIEWER`), per-server overrides, explicit denials, effective permission checks, and confirmed resets.
  - `/audit list|settings|channel|retention`: Queries paginated persistent audit logs with filters and configures optional audit channel delivery and bounded retention.
  - `/dashboard setup|list|refresh|settings|remove`: Creates, inspects, manually refreshes, configures, and safely removes persistent interactive Discord server dashboards.
  - `/monitor setup|enable|disable|status|settings|list`: Configures adaptive background monitoring intervals (guild-wide defaults or per-server overrides), inspects scheduler/cache health, and lists monitored servers.
  - `/alerts setup|list|settings|enable|disable|test`: Configures private alert channels, authorized mention roles, lifecycle transitions, sustained resource threshold alerts (including unlimited-allocation raw/MiB fallbacks), cooldowns, and sends test notifications.
  - `/console command|logs`: Sends single-line console commands (`POST /api/client/servers/{server}/command`, never auto-retried) and retrieves bounded sanitized recent console logs over short-lived SSRF-checked Wings WebSockets with ephemeral inline/attachment output (never persisted to audit logs or disk).
- **Role-Based Access Control (RBAC)**: Deny-by-default authorization across `ADMIN`, `OPERATOR`, and `VIEWER` role tiers with guild-wide and per-server assignments.
  - **Bootstrap & Recovery**: Before `/permissions setup`, the Discord guild owner and members with `Administrator` or `Manage Server` have bootstrap access. Once `/permissions setup` initializes RBAC, `Manage Server` no longer grants PanelCord access. The Discord guild owner always retains RBAC recovery, and Discord `Administrator` emergency recovery triggers automatically if enabled (`recovery_enabled`) and zero active guild-wide PanelCord Admins remain (including when assigned roles were deleted).
  - **Precedence**: Server explicit `DENY` > Guild explicit `DENY` > Server explicit `GRANT` > Server role level > Guild explicit `GRANT` > Guild role level > Deny-by-default. Applicable explicit denials override ordinary grants, including guild-wide denials conflicting with server-specific grants.
- **Persistent Audit Logging**: Two-phase intent (`PENDING`) and outcome (`ACCEPTED`, `CONFIRMED`, `REJECTED`, `FAILED`, `UNCERTAIN`) persistence in PostgreSQL. Sensitive mutations fail closed before executing if persistent audit intent recording is unavailable, while Discord audit channel delivery failures never delete or block persisted database audit records.
- **Structured Logging**: Uses `pino` with pretty-printing in development and automatic credential redaction (tokens, passwords, database URLs).
- **Graceful Shutdown**: Handles `SIGINT` and `SIGTERM` signals, ensuring clean Discord gateway disconnection and database connection pool termination.
- **Environment Validation**: Validates all configuration at runtime using `zod` to prevent silent misconfigurations.
- **Database Integration**: PostgreSQL database integration prepared with Prisma ORM.
- **Containerization**: Multi-stage `Dockerfile` (distroless/alpine, non-root user) and `docker-compose.yml` with healthchecks.

---

## Getting Started

### Prerequisites

- **Node.js** >= 22.0.0
- **pnpm** >= 12.0.0
- **PostgreSQL** >= 15 (or Docker)

### 1. Installation

Clone the repository and install dependencies:

```bash
pnpm install
```

### 2. Environment Configuration

Copy the example environment configuration file and provide your credentials:

```bash
cp .env.example .env
```

| Variable                             | Description                                                                                | Default / Example                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `DISCORD_TOKEN`                      | Discord Bot Token from Developer Portal                                                    | Required                                                        |
| `DISCORD_CLIENT_ID`                  | Application ID from Developer Portal                                                       | Required                                                        |
| `DISCORD_GUILD_ID`                   | Guild ID for instant development command sync                                              | Optional                                                        |
| `DATABASE_URL`                       | PostgreSQL connection URL                                                                  | `postgresql://user:pass@localhost:5432/panelcord?schema=public` |
| `NODE_ENV`                           | Application environment (`development`, `test`, `production`)                              | `development`                                                   |
| `LOG_LEVEL`                          | Pino logging level (`fatal`, `error`, `warn`, `info`, `debug`, `trace`)                    | `info`                                                          |
| `PTERODACTYL_ALLOW_PRIVATE_NETWORKS` | Allow connections to private/RFC 1918/loopback addresses (for self-hosted home-lab panels) | `false`                                                         |
| `PANELCORD_ENCRYPTION_KEY`           | 32-byte hex key for AES-256-GCM credential encryption (`openssl rand -hex 32`)             | Required for persistent panel storage                           |

### 3. Generate Database Client

```bash
pnpm prisma:generate
```

### 4. Deploy Slash Commands

Register application slash commands with Discord:

```bash
pnpm deploy:commands
```

### 5. Start Development Server

```bash
pnpm dev
```

---

## Available Scripts

| Command                | Description                                                             |
| ---------------------- | ----------------------------------------------------------------------- |
| `pnpm dev`             | Starts bot in watch mode with `tsx`                                     |
| `pnpm build`           | Compiles TypeScript into self-contained bundles in `dist/` using `tsup` |
| `pnpm start`           | Runs the compiled production build from `dist/index.js`                 |
| `pnpm lint`            | Checks code with ESLint                                                 |
| `pnpm lint:fix`        | Automatically fixes ESLint warnings and errors                          |
| `pnpm format`          | Formats all code with Prettier                                          |
| `pnpm format:check`    | Checks code formatting with Prettier                                    |
| `pnpm test`            | Runs the unit test suite with Vitest                                    |
| `pnpm deploy:commands` | Registers slash commands with Discord API                               |
| `pnpm prisma:generate` | Generates the Prisma client                                             |

---

## Running with Docker Compose

Run the entire stack (PostgreSQL database + PanelCord bot):

```bash
docker compose up -d --build
```

View logs:

```bash
docker compose logs -f bot
```

---

## Security & SSRF Protection Architecture

PanelCord implements defense-in-depth protections when communicating with external Pterodactyl panels:

### 1. Default-Deny for Multi-Tenant Deployments

In centrally hosted environments, untrusted Discord users connect panels via slash commands or interactive modals. To prevent Server-Side Request Forgery (SSRF) against internal bot infrastructure:

- **Private Networks Denied by Default**: Loopback (`127.0.0.0/8`, `localhost`, `::1`), RFC 1918 subnets (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), and IPv6 Unique Local addresses (`fc00::/7`) are blocked out-of-the-box.
- **Untrusted User Override Prevention**: The `allowPrivateNetworks` configuration is locked at the host process environment level. Discord users supplying panel connection parameters cannot bypass this policy.

### 2. Self-Hosted / Home-Lab Deployment Opt-In

Self-hosters running both PanelCord and their Pterodactyl panel within a private home-lab or local Docker network can enable internal connectivity by setting:

```env
PTERODACTYL_ALLOW_PRIVATE_NETWORKS=true
```

When enabled, PanelCord permits connections to LAN IP addresses (e.g., `http://192.168.1.100:8080` or `http://localhost:80`).

### 3. Unconditional Metadata & Broadcast Blocking

Regardless of the `PTERODACTYL_ALLOW_PRIVATE_NETWORKS` setting, cloud metadata services and reserved ranges are **never** permitted:

- **Cloud Metadata**: `169.254.169.254`, `169.254.170.2` (AWS), `fd00:ec2::254`, `metadata.google.internal`, `metadata.goog`.
- **Link-Local & Broadcast**: `169.254.0.0/16`, `fe80::/10`, `0.0.0.0`, `255.255.255.255`, and `::`.

### 4. Remaining DNS Rebinding Risks & Production Egress Firewalls

> [!IMPORTANT]
> Node.js native `fetch` uses the host operating system's DNS resolver. An attacker who controls a public domain name with an extremely low TTL could pass initial validation with a public IP and subsequently rebind the domain to an internal IP address before the socket is established.
>
> **Required Production Protections**:
> Centrally hosted production deployments running in cloud environments (AWS ECS/EKS, GCP Cloud Run/GKE, Kubernetes) must implement network-level egress firewalls:
>
> - Restrict outbound HTTP/HTTPS egress via network security groups or Calico/Cilium network policies.
> - Drop all outbound traffic directed at `169.254.169.254/32` (metadata) and internal RFC 1918 CIDR blocks at the container or VM firewall boundary.

---

## Secure Credential Storage & Encryption Architecture

PanelCord uses authenticated encryption (AES-256-GCM) to protect Pterodactyl Client API keys stored in PostgreSQL:

### 1. Cryptographic Design

- **Algorithm**: `AES-256-GCM` authenticated symmetric encryption using Node.js `node:crypto`.
- **Master Key**: 32-byte (256-bit) cryptographically strong key supplied via `PANELCORD_ENCRYPTION_KEY`.
- **Unique IV**: A fresh, random 12-byte (96-bit) Initialization Vector (`crypto.randomBytes(12)`) is generated for every single encryption operation. IVs are never reused.
- **Integrity & Authentication Tag**: 16-byte (128-bit) GCM authentication tag verifies ciphertext integrity and authenticity upon decryption. Any modification to ciphertext, tag, or key immediately aborts decryption.
- **Contextual AAD Binding**: Additional Authenticated Data (`panelcord:aad:v1:<guildId>:<connectionId>`) binds the ciphertext to the owning Discord guild and connection record. Ciphertext cannot be moved or swapped between guild records without triggering authentication failures.
- **Key Versioning**: Records track `encryptionKeyVersion` (version 1) to support future cryptographic key rotation.

### 2. Master Key Generation

Generate a cryptographically secure 32-byte hexadecimal key using `openssl`:

```bash
openssl rand -hex 32
```

Add the generated key to your `.env` file:

```env
PANELCORD_ENCRYPTION_KEY=your_generated_64_character_hex_key_here
```

### 3. Backup, Recovery & Key Loss Implications

> [!CAUTION]
> **CRITICAL: Losing `PANELCORD_ENCRYPTION_KEY` permanently renders all stored Pterodactyl credentials unrecoverable.**
>
> - **Database Backups**: Backups of the PostgreSQL database contain only AES-256-GCM ciphertext, unique IVs, and authentication tags. Without the master key, database records cannot be decrypted by anyone.
> - **Disaster Recovery**: Always store a secure backup of `PANELCORD_ENCRYPTION_KEY` in your production secret manager (e.g. AWS Secrets Manager, HashiCorp Vault, 1Password Secrets).
> - **Zero Fallback**: PanelCord fails closed. It will never fall back to plaintext storage or insecure encryption if the key is missing or invalid.
> - **Future Key Rotation**: The schema and encryption service support versioned ciphertext (`encryptionKeyVersion`). When rotating keys, a migration worker can decrypt with key version $N$ and re-encrypt with key version $N+1$.

---

## Secure Credential Storage & Encryption Architecture

PanelCord uses authenticated encryption (AES-256-GCM) to protect Pterodactyl Client API keys stored in PostgreSQL:

### 1. Cryptographic Design

- **Algorithm**: `AES-256-GCM` authenticated symmetric encryption using Node.js `node:crypto`.
- **Master Key**: 32-byte (256-bit) cryptographically strong key supplied via `PANELCORD_ENCRYPTION_KEY`.
- **Unique IV**: A fresh, random 12-byte (96-bit) Initialization Vector (`crypto.randomBytes(12)`) is generated for every single encryption operation. IVs are never reused.
- **Integrity & Authentication Tag**: 16-byte (128-bit) GCM authentication tag verifies ciphertext integrity and authenticity upon decryption. Any modification to ciphertext, tag, or key immediately aborts decryption.
- **Contextual AAD Binding**: Additional Authenticated Data (`panelcord:aad:v1:<guildId>:<connectionId>`) binds the ciphertext to the owning Discord guild and connection record. Ciphertext cannot be moved or swapped between guild records without triggering authentication failures.
- **Key Versioning**: Records track `encryptionKeyVersion` (version 1) to support future cryptographic key rotation.

### 2. Master Key Generation

Generate a cryptographically secure 32-byte hexadecimal key using `openssl`:

```bash
openssl rand -hex 32
```

Add the generated key to your `.env` file:

```env
PANELCORD_ENCRYPTION_KEY=your_generated_64_character_hex_key_here
```

### 3. Backup, Recovery & Key Loss Implications

> [!CAUTION]
> **CRITICAL: Losing `PANELCORD_ENCRYPTION_KEY` permanently renders all stored Pterodactyl credentials unrecoverable.**
>
> - **Database Backups**: Backups of the PostgreSQL database contain only AES-256-GCM ciphertext, unique IVs, and authentication tags. Without the master key, database records cannot be decrypted by anyone.
> - **Disaster Recovery**: Always store a secure backup of `PANELCORD_ENCRYPTION_KEY` in your production secret manager (e.g. AWS Secrets Manager, HashiCorp Vault, 1Password Secrets).
> - **Zero Fallback**: PanelCord fails closed. It will never fall back to plaintext storage or insecure encryption if the key is missing or invalid.
> - **Future Key Rotation**: The schema and encryption service support versioned ciphertext (`encryptionKeyVersion`). When rotating keys, a migration worker can decrypt with key version $N$ and re-encrypt with key version $N+1$.

---

## License

This project is licensed under the [MIT License](LICENSE).
