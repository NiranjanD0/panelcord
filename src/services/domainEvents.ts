import type { PowerSignal } from "./pterodactyl/types/index.js";

export type RbacChangedListener = (event: { guildId: string }) => void;
export type ServerUnlinkedListener = (event: { guildId: string; serverMappingId: string }) => void;
export type PanelDisconnectedListener = (event: {
  guildId: string;
  panelConnectionId: string;
}) => void;
export type ServerPowerAcceptedListener = (event: {
  guildId: string;
  serverMappingId: string;
  signal: PowerSignal;
  observedAt: Date;
}) => void;
export type ServerActivityListener = (event: {
  guildId: string;
  serverMappingId: string;
  observedAt: Date;
}) => void;

/**
 * Lightweight process-local typed event bus allowing leaf services (Authorization,
 * ServerMapping, PanelCredential, ServerPower) to notify dashboard privacy and
 * adaptive monitoring coordinators without introducing circular module dependencies.
 */
class DomainEventBus {
  private readonly rbacListeners = new Set<RbacChangedListener>();
  private readonly unlinkListeners = new Set<ServerUnlinkedListener>();
  private readonly panelDisconnectListeners = new Set<PanelDisconnectedListener>();
  private readonly powerAcceptedListeners = new Set<ServerPowerAcceptedListener>();
  private readonly activityListeners = new Set<ServerActivityListener>();

  public onRbacChanged(listener: RbacChangedListener): () => void {
    this.rbacListeners.add(listener);
    return () => this.rbacListeners.delete(listener);
  }

  public emitRbacChanged(guildId: string): void {
    for (const listener of this.rbacListeners) {
      try {
        listener({ guildId });
      } catch {
        // Listener isolation
      }
    }
  }

  public onServerUnlinked(listener: ServerUnlinkedListener): () => void {
    this.unlinkListeners.add(listener);
    return () => this.unlinkListeners.delete(listener);
  }

  public emitServerUnlinked(guildId: string, serverMappingId: string): void {
    for (const listener of this.unlinkListeners) {
      try {
        listener({ guildId, serverMappingId });
      } catch {
        // Listener isolation
      }
    }
  }

  public onPanelDisconnected(listener: PanelDisconnectedListener): () => void {
    this.panelDisconnectListeners.add(listener);
    return () => this.panelDisconnectListeners.delete(listener);
  }

  public emitPanelDisconnected(guildId: string, panelConnectionId: string): void {
    for (const listener of this.panelDisconnectListeners) {
      try {
        listener({ guildId, panelConnectionId });
      } catch {
        // Listener isolation
      }
    }
  }

  public onServerPowerAccepted(listener: ServerPowerAcceptedListener): () => void {
    this.powerAcceptedListeners.add(listener);
    return () => this.powerAcceptedListeners.delete(listener);
  }

  public emitServerPowerAccepted(
    guildId: string,
    serverMappingId: string,
    signal: PowerSignal,
    observedAt = new Date(),
  ): void {
    for (const listener of this.powerAcceptedListeners) {
      try {
        listener({ guildId, serverMappingId, signal, observedAt });
      } catch {
        // Listener isolation
      }
    }
  }

  public onServerActivity(listener: ServerActivityListener): () => void {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  }

  public emitServerActivity(
    guildId: string,
    serverMappingId: string,
    observedAt = new Date(),
  ): void {
    for (const listener of this.activityListeners) {
      try {
        listener({ guildId, serverMappingId, observedAt });
      } catch {
        // Listener isolation
      }
    }
  }
}

export const domainEvents = new DomainEventBus();
