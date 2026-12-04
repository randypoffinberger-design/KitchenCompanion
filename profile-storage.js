(() => {
  'use strict';

  const DEVICE_KEY = 'kitchenCompanion.device.v1';
  const SHARED_KEY = 'kitchenCompanion.shared.v1';
  const PROFILE_PREFIX = 'kitchenCompanion.profile.v1.';
  const LEGACY_KEY = 'recipeEngineState.v1';
  const DB_NAME = 'kitchen-companion';
  const DB_VERSION = 2;
  const BACKUP_KEY = 'kitchenCompanion.safetyBackups.v1';
  const MAX_AUTOMATIC_BACKUPS = 10;
  const MAX_INDEXED_DB_SNAPSHOTS = 20;
  const INDEXED_DB_SNAPSHOT_INTERVAL_MS = 15 * 60 * 1000;
  const MAX_MANUAL_BACKUPS = 10;
  const STARTUP_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const APP_VERSION = '0.23.5';
  const STORAGE_SCHEMA_VERSION = 2;

  const clone = value => JSON.parse(JSON.stringify(value));
  const uuid = () => globalThis.crypto?.randomUUID?.() || `profile-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const now = () => new Date().toISOString();

  class KCProfileStore {
    constructor(options = {}) {
      this._storage = options.storage;
      this.durable = options.durable;
      this.device = null;
      this.shared = null;
      this.activeProfile = null;
      this.recoveryRequired = false;
      this.recoveryReason = '';
      this.freshInstallAllowed = false;
      this.initialize();
    }

    get storage() { return this._storage || localStorage; }
    flush(reason = 'save', pin = false, forceHistory = false) { return this.durable ? this.durable.flush(reason, pin, forceHistory) : Promise.resolve(); }
    sharedRecoveryPoint(snapshot, reason, kinds = ['shopping','pantry']) {
      const storage=this.collectStorageSnapshot({includeModules:true});
      const key=PROFILE_PREFIX+this.activeProfile.profileId,profile=JSON.parse(storage[key]);
      for(const bucket of Object.values(snapshot))Object.assign(profile,clone(bucket));
      storage[key]=JSON.stringify(profile);
      return {id:uuid(),createdAt:now(),source:reason,reason,snapshot:storage,snapshotMode:'full',kinds};
    }
    async recoveryPoints() {
      const points = this.getSafetyBackups().map(item => ({...clone(item), id:`quick:${item.id}`, source:'Local checkpoint'}));
      if (this.durable) for (const entry of await this.durable.history()) {
        const snapshot = Object.fromEntries(Object.entries(entry.entries).filter(([key]) => (key.startsWith('kitchenCompanion.') && key !== BACKUP_KEY) || key === LEGACY_KEY));
        if (Object.keys(snapshot).length) points.push({id:`durable:${entry.id}`,createdAt:entry.createdAt,reason:entry.reason,source:entry.pinned?'Preserved recovery copy':'Saved browser history',snapshot,snapshotMode:'full'});
      }
      if ('indexedDB' in window) {
        const old = await new Promise(resolve => {
          const request = indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = () => request.transaction.abort();
          request.onsuccess = () => resolve(request.result); request.onerror = () => resolve(null);
          request.onblocked = () => resolve(null);
        });
        if (old) {
          try {
            if (old.objectStoreNames.contains('recoverySnapshots')) {
              const snapshots = await new Promise((resolve,reject) => {
                const request=old.transaction('recoverySnapshots','readonly').objectStore('recoverySnapshots').getAll();
                request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
              });
              for (const entry of snapshots) if(entry.snapshot) points.push({...clone(entry),id:`previous:${entry.id}`,source:'Previous browser recovery history'});
            }
          } finally {old.close();}
        }
      }
      return points.sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt));
    }
    recoveryItems(point, kind) {
      if(point.kinds && !point.kinds.includes(kind))throw new Error('This recovery copy does not include that collection.');
      this.validateStorageSnapshot(point.snapshot);
      const raw=point.snapshot[PROFILE_PREFIX+this.activeProfile.profileId];
      if(!raw) throw new Error('This copy does not contain the active profile. Export it for review or switch to its original profile.');
      const profile=JSON.parse(raw),field={shopping:'shoppingList',pantry:'pantryItems',recipes:'personalRecipes'}[kind];
      if(!field || !Array.isArray(profile[field])) throw new Error('This recovery copy does not contain that collection.');
      return clone(profile[field]);
    }
    mergeRecoveredItems(current, incoming, selectedIds) {
      const selected=new Set(selectedIds),result=clone(current),byId=new Map(result.map(item=>[item.id,item]));
      for(const item of incoming) {
        if(!selected.has(item.id))continue;
        const existing=byId.get(item.id);
        if(existing && JSON.stringify(existing)===JSON.stringify(item))continue;
        const recovered=clone(item);
        if(existing){recovered.id=uuid();recovered.name=`${item.name || 'Recovered item'} (recovered copy)`;recovered.normalizedName=recovered.name.toLowerCase();}
        result.push(recovered);byId.set(recovered.id,recovered);
      }
      return result;
    }
    static async open() {
      if (!window.indexedDB) return new KCProfileStore();
      if (!window.SKDurableStorage) throw new Error('The app update is incomplete. Close and reopen SK.');
      const durable = await window.SKDurableStorage.open(localStorage, window.indexedDB);
      const store = new KCProfileStore({storage:durable.storage, durable});
      await store.flush('startup');
      return store;
    }

    defaultProfileData(profileId) {
      return {
        schemaVersion: 2,
        profileId,
        personalRecipes: [],
        householdRecipes: {},
        favorites: [], recipeNotes: {}, nutritionEstimates: {}, hiddenRecipes: [], customCategories: [],
        shoppingList: [], regularItems: [], pantryItems: [], stores: ['Unassigned', 'Costco', 'Walmart'],
        settings: { darkMode:false, metricHelpers:false, accentColor:'#c80d3e', wakeLockMode:'recipes-and-timers', alarmVolume:0.85, alarmSoundEnabled:true, alarmTone:'bell' },
        ratings: {}, learnedStorePreferences: {}, learnedShoppingGroups: {}, learnedAisles: {}, manualCrossLinks: [],
        mealPlans: {}, mealPlannerPreferences: { template:{}, recipes:{} }, mealPlanHistory: [],
        createdAt: now(), updatedAt: now()
      };
    }

    defaultShared() {
      return { schemaVersion:1, modules:[], moduleSources:{}, timers:[], backupMeta:{}, createdAt:now(), updatedAt:now() };
    }


    collectStorageSnapshot(options = {}) {
      const includeModules = !!options.includeModules;
      const values = {};
      for (let i = 0; i < this.storage.length; i += 1) {
        const key = this.storage.key(i);
        if (!key || !key.startsWith('kitchenCompanion.') || key === BACKUP_KEY) continue;
        const raw = this.storage.getItem(key);
        if (key === SHARED_KEY && !includeModules) {
          try {
            const shared = JSON.parse(raw);
            shared.modules = [];
            shared.checkpointModulesOmitted = true;
            values[key] = JSON.stringify(shared);
          } catch { values[key] = raw; }
        } else values[key] = raw;
      }
      return values;
    }

    fullSnapshotReason(reason) {
      return ['before-module-import','before-module-update','before-module-uninstall'].includes(reason);
    }

    compactSnapshot(snapshot) {
      const compact = {};
      Object.entries(snapshot || {}).forEach(([key, raw]) => {
        if (key === LEGACY_KEY || key.startsWith(`${LEGACY_KEY}.`)) return;
        if (key === SHARED_KEY) {
          try {
            const shared = JSON.parse(raw);
            shared.modules = [];
            shared.checkpointModulesOmitted = true;
            compact[key] = JSON.stringify(shared);
          } catch { compact[key] = raw; }
        } else compact[key] = raw;
      });
      return compact;
    }

    hydrateSnapshot(backup) {
      const snapshot = clone(backup.snapshot);
      if (backup.snapshotMode !== 'compact') return snapshot;
      if (snapshot[SHARED_KEY]) {
        const savedShared = JSON.parse(snapshot[SHARED_KEY]);
        let currentModules = [];
        try { currentModules = JSON.parse(this.storage.getItem(SHARED_KEY))?.modules || []; } catch {}
        savedShared.modules = currentModules;
        delete savedShared.checkpointModulesOmitted;
        snapshot[SHARED_KEY] = JSON.stringify(savedShared);
      }
      return snapshot;
    }

    validateStorageSnapshot(snapshot) {
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Checkpoint data is missing or damaged.');
      const keys = Object.keys(snapshot);
      if (!keys.length) throw new Error('No Serenity Kitchen data was available to protect.');
      for (const key of keys) {
        if (!(key.startsWith('kitchenCompanion.') || key === LEGACY_KEY) || key === BACKUP_KEY) throw new Error(`Checkpoint contains an unsupported storage key: ${key}`);
        if (typeof snapshot[key] !== 'string') throw new Error(`Checkpoint entry ${key} is damaged.`);
        try { JSON.parse(snapshot[key]); } catch { throw new Error(`Checkpoint entry ${key} is not valid saved data.`); }
      }
      return true;
    }

    writeAndVerify(key, value) {
      this.storage.setItem(key, value);
      if (this.storage.getItem(key) !== value) throw new Error(`Browser storage could not verify ${key}.`);
    }

    semanticFingerprint(snapshot) {
      const stripVolatile = value => {
        if (Array.isArray(value)) return value.map(stripVolatile);
        if (!value || typeof value !== 'object') return value;
        const output = {};
        Object.keys(value).sort().forEach(key => {
          if (['updatedAt','lastUsedAt','lastOpenedAt','lastSavedAt'].includes(key)) return;
          output[key] = stripVolatile(value[key]);
        });
        return output;
      };
      const normalized = {};
      Object.keys(snapshot).sort().forEach(key => {
        const raw = snapshot[key];
        try { normalized[key] = stripVolatile(JSON.parse(raw)); }
        catch { normalized[key] = raw; }
      });
      return JSON.stringify(normalized);
    }

    backupKind(reason) {
      return reason === 'manual-checkpoint' ? 'manual' : 'automatic';
    }

    normalizeSafetyBackups(backups = this.getSafetyBackups()) {
      return backups.filter(item => item?.snapshot && item?.createdAt).map(item => ({
        ...item,
        kind: item.kind || this.backupKind(item.reason),
        appVersion: item.appVersion || '0.11.5.2',
        snapshotMode: item.snapshotMode || 'full',
        fingerprint: item.fingerprint || this.semanticFingerprint(item.snapshot)
      })).sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    }

    compactBackup(backup) {
      if (backup.snapshotMode === 'compact') return backup;
      const snapshot = this.compactSnapshot(backup.snapshot);
      return { ...backup, snapshotMode:'compact', snapshot, fingerprint:this.semanticFingerprint(snapshot) };
    }

    retainSafetyBackups(backups) {
      const normalized = this.normalizeSafetyBackups(backups);
      const manual = normalized.filter(item => item.kind === 'manual').slice(0, MAX_MANUAL_BACKUPS).map(item => this.compactBackup(item));
      let keptFull = false;
      const automatic = normalized.filter(item => item.kind !== 'manual').slice(0, MAX_AUTOMATIC_BACKUPS).map(item => {
        if (item.snapshotMode === 'full' && !keptFull) { keptFull = true; return item; }
        return this.compactBackup(item);
      });
      return [...manual, ...automatic].sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    }

    saveSafetyBackups(backups) {
      // Never make a new backup fit by discarding the existing recovery point.
      // A quota-rejected setItem leaves the old value intact. The normal
      // count-based retention policy is handled before this write.
      this.writeAndVerify(BACKUP_KEY, JSON.stringify(backups));
    }

    createSafetyBackup(reason = 'startup', options = {}) {
      try {
        const snapshotMode = this.fullSnapshotReason(reason) ? 'full' : 'compact';
        const snapshot = this.collectStorageSnapshot({ includeModules:snapshotMode === 'full' });
        this.validateStorageSnapshot(snapshot);
        const fingerprint = this.semanticFingerprint(snapshot);
        const backups = this.normalizeSafetyBackups();
        const kind = options.kind || this.backupKind(reason);
        const comparable = backups.find(item => item.kind === kind);
        if (!options.force && comparable?.fingerprint === fingerprint) return comparable;
        const backup = { id:uuid(), createdAt:now(), reason, kind, appVersion:APP_VERSION, schemaVersion:STORAGE_SCHEMA_VERSION, snapshotMode, fingerprint, snapshot };
        const retained = this.retainSafetyBackups([backup, ...backups]);
        this.saveSafetyBackups(retained);
        const saved = this.getSafetyBackups().find(item => item.id === backup.id);
        if (!saved || saved.fingerprint !== fingerprint) throw new Error('Checkpoint verification failed.');
        return backup;
      } catch (error) {
        console.warn('Safety backup failed.', error);
        if (options.required) throw error;
        return null;
      }
    }

    compactSafetyBackups() {
      const backups = this.normalizeSafetyBackups();
      const compacted = [];
      let newestStartupTime = null;
      const seenAutomaticFingerprints = new Set();
      for (const backup of backups) {
        if (backup.reason === 'startup') {
          const backupTime = Date.parse(backup.createdAt);
          if (Number.isFinite(backupTime) && newestStartupTime !== null && newestStartupTime - backupTime < STARTUP_BACKUP_INTERVAL_MS) continue;
          if (Number.isFinite(backupTime)) newestStartupTime = backupTime;
        }
        if (backup.kind !== 'manual') {
          const duplicateKey = `${backup.reason}:${backup.fingerprint}`;
          if (seenAutomaticFingerprints.has(duplicateKey)) continue;
          seenAutomaticFingerprints.add(duplicateKey);
        }
        compacted.push(backup);
      }
      const retained = this.retainSafetyBackups(compacted);
      if (JSON.stringify(retained) !== JSON.stringify(this.getSafetyBackups())) {
        try { this.saveSafetyBackups(retained); }
        catch (error) { console.warn('Checkpoint cleanup was skipped because storage is not writable.', error); }
      }
      return retained;
    }

    createStartupSafetyBackup() {
      const backups = this.compactSafetyBackups();
      const latestLifecycle = backups.find(backup => backup.reason === 'startup' || backup.reason === 'engine-update');
      const snapshot = this.collectStorageSnapshot();
      if (!Object.keys(snapshot).length) return null;
      const fingerprint = this.semanticFingerprint(snapshot);
      if (!latestLifecycle) return this.createSafetyBackup('startup', { force:true });
      if (latestLifecycle.appVersion !== APP_VERSION) return this.createSafetyBackup('engine-update', { force:true });
      const latestLifecycleTime = Date.parse(latestLifecycle.createdAt);
      const due = !Number.isFinite(latestLifecycleTime) || Date.now() - latestLifecycleTime >= STARTUP_BACKUP_INTERVAL_MS;
      if (due && latestLifecycle.fingerprint !== fingerprint) return this.createSafetyBackup('startup', { force:true });
      return latestLifecycle;
    }

    getSafetyBackups() {
      try { return JSON.parse(this.storage.getItem(BACKUP_KEY)) || []; } catch { return []; }
    }

    restoreSafetyBackup(backupId) {
      const backup = this.getSafetyBackups().find(item => item.id === backupId);
      if (!backup?.snapshot) throw new Error('Safety backup not found.');
      this.validateStorageSnapshot(backup.snapshot);
      this.createSafetyBackup('before-restore', { force:true, required:true });
      const restoredSnapshot = this.hydrateSnapshot({ ...backup, snapshotMode:backup.snapshotMode || 'full' });
      const current = this.collectStorageSnapshot({ includeModules:true });
      try {
        Object.keys(current).filter(key => !(key in restoredSnapshot)).forEach(key => this.storage.removeItem(key));
        Object.keys(restoredSnapshot).forEach(key => this.writeAndVerify(key, restoredSnapshot[key]));
      } catch (error) {
        Object.keys(this.collectStorageSnapshot()).forEach(key => this.storage.removeItem(key));
        Object.keys(current).forEach(key => this.storage.setItem(key, current[key]));
        throw new Error(`Checkpoint restore was rolled back: ${error.message}`);
      }
      return true;
    }

    getDiagnostics() {
      const backups = this.getSafetyBackups();
      const validBackupCount = backups.filter(backup => {
        try { return this.validateStorageSnapshot(backup.snapshot); } catch { return false; }
      }).length;
      const storageBytes = this.getDiagnosticsStorageBytes();
      return { storageSchemaVersion:STORAGE_SCHEMA_VERSION, activeProfileId:this.activeProfile?.profileId || this.device?.activeProfileId || '', profileCount:this.device?.profiles?.length || 0, moduleCount:this.shared?.modules?.length || 0, lastBackupAt:backups[0]?.createdAt || null, backupCount:backups.length, validBackupCount, manualBackupCount:backups.filter(item => item.kind === 'manual').length, automaticBackupCount:backups.filter(item => item.kind !== 'manual').length, fullBackupCount:backups.filter(item => item.snapshotMode === 'full').length, storageBytes, recoveredAt:sessionStorage.getItem('kitchenCompanion.recoveredCheckpoint'), migration:this.device?.migration || null };
    }

    loadCurrentStorage() {
      const device = JSON.parse(this.storage.getItem(DEVICE_KEY));
      const shared = JSON.parse(this.storage.getItem(SHARED_KEY));
      if (!device?.profiles?.length || !shared) return false;
      const savedProfile = this.readProfile(device.activeProfileId);
      if (!savedProfile) throw new Error('The active profile record is unavailable. Startup was stopped before a blank profile could replace it.');
      this.device = device;
      try { this.normalizeProfileMetadata(); }
      catch (error) { console.warn('Profile metadata cleanup was skipped because storage is not writable.', error); }
      this.shared = shared;
      this.activeProfile = this.normalizeProfileData(savedProfile);
      this.markProfileUsed(device.activeProfileId);
      try { this.persistAll(); }
      catch (error) { console.warn('Loaded profile data, but startup normalization could not be saved.', error); }
      return true;
    }

    recoverLatestValidCheckpoint() {
      const original = this.collectStorageSnapshot({ includeModules:true });
      for (const backup of this.normalizeSafetyBackups()) {
        try {
          this.validateStorageSnapshot(backup.snapshot);
          const restoredSnapshot = this.hydrateSnapshot(backup);
          Object.keys(this.collectStorageSnapshot()).forEach(key => this.storage.removeItem(key));
          Object.keys(restoredSnapshot).forEach(key => this.writeAndVerify(key, restoredSnapshot[key]));
          if (this.loadCurrentStorage()) return backup;
        } catch (error) {
          console.warn('A recovery checkpoint could not be used.', error);
          Object.keys(this.collectStorageSnapshot()).forEach(key => this.storage.removeItem(key));
          Object.keys(original).forEach(key => this.storage.setItem(key, original[key]));
        }
      }
      Object.keys(this.collectStorageSnapshot()).forEach(key => this.storage.removeItem(key));
      Object.keys(original).forEach(key => this.storage.setItem(key, original[key]));
      return null;
    }

    optimizeStorage() {
      const before = this.getDiagnosticsStorageBytes();
      const backups = this.compactSafetyBackups();
      const hasVerifiedCheckpoint = backups.some(backup => {
        try { return this.validateStorageSnapshot(backup.snapshot); } catch { return false; }
      });
      if (hasVerifiedCheckpoint) {
        [LEGACY_KEY, `${LEGACY_KEY}.preProfiles`, `${LEGACY_KEY}.preUpdate`, `${LEGACY_KEY}.rollback`].forEach(key => this.storage.removeItem(key));
      }
      const after = this.getDiagnosticsStorageBytes();
      return { beforeBytes:before, afterBytes:after, freedBytes:Math.max(0, before-after), backupCount:backups.length };
    }

    getDiagnosticsStorageBytes() {
      return Array.from({length:this.storage.length}, (_, index) => {
        const key = this.storage.key(index) || '';
        return (key.length + (this.storage.getItem(key) || '').length) * 2;
      }).reduce((sum, bytes) => sum + bytes, 0);
    }

    initialize() {
      try { this.createStartupSafetyBackup(); }
      catch (error) { console.warn('Startup checkpoint maintenance was skipped so the app can continue loading.', error); }
      try {
        if (this.loadCurrentStorage()) {
          try { this.optimizeStorage(); }
          catch (error) { console.warn('Startup storage optimization was skipped so the app can continue loading.', error); }
          return;
        }
      } catch (error) { console.warn('Profile storage could not be loaded.', error); }
      try {
        const recovered = this.recoverLatestValidCheckpoint();
        if (recovered) {
          sessionStorage.setItem('kitchenCompanion.recoveredCheckpoint', recovered.createdAt);
          return;
        }
      } catch (error) { console.warn('Startup recovery failed.', error); }
      const hasKnownStorage = !!this.storage.getItem(DEVICE_KEY) || !!this.storage.getItem(SHARED_KEY) || !!this.storage.getItem(LEGACY_KEY);
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      this.enterReadOnlyRecovery(hasKnownStorage
        ? 'Saved profile storage is incomplete or unavailable.'
        : offline
          ? 'Serenity Kitchen opened offline without access to its saved local profile.'
          : 'Serenity Kitchen is checking for an existing local profile before completing first-time setup.', !hasKnownStorage);
    }

    enterReadOnlyRecovery(reason, freshInstallAllowed = false) {
      const profileId = `recovery-${uuid()}`;
      const createdAt = now();
      this.recoveryRequired = true;
      this.recoveryReason = reason;
      this.freshInstallAllowed = freshInstallAllowed;
      this.device = {
        schemaVersion:1,
        activeProfileId:profileId,
        profiles:[{ profileId, displayName:'Recovering profile…', color:'#0f766e', kind:'personal', setupComplete:true, createdAt, updatedAt:createdAt, migrationStatus:'read-only-recovery', avatarType:'initials', avatarValue:'' }]
      };
      this.shared = this.defaultShared();
      this.activeProfile = this.defaultProfileData(profileId);
    }

    needsStorageRecovery() { return this.recoveryRequired; }
    storageRecoveryMessage() { return this.recoveryReason; }
    canInitializeFreshStorage() { return this.recoveryRequired && this.freshInstallAllowed; }
    initializeFreshStorage() {
      if (!this.canInitializeFreshStorage()) throw new Error('Existing saved data may still be recoverable; a blank profile was not created.');
      this.recoveryRequired = false;
      this.freshInstallAllowed = false;
      this.migrateLegacy();
      return true;
    }

    initializeFreshBrowserStorage() {
      if (!this.recoveryRequired) throw new Error('Serenity Kitchen is not waiting for storage recovery.');
      const previous = this.collectStorageSnapshot({ includeModules:true });
      try {
        Object.keys(previous).forEach(key => this.storage.removeItem(key));
        this.recoveryRequired = false;
        this.freshInstallAllowed = false;
        this.migrateLegacy();
        if (!this.loadCurrentStorage()) throw new Error('The new browser kitchen could not be verified.');
        return true;
      } catch (error) {
        Object.keys(this.collectStorageSnapshot({ includeModules:true })).forEach(key => this.storage.removeItem(key));
        Object.entries(previous).forEach(([key, value]) => this.storage.setItem(key, value));
        this.enterReadOnlyRecovery('Fresh setup failed, so the previous browser storage was kept.');
        throw error;
      }
    }

    restoreExternalBackup(payload) {
      if (!this.recoveryRequired) throw new Error('Serenity Kitchen is not waiting for storage recovery.');
      const incoming = payload?.state;
      if (!incoming || typeof incoming !== 'object' || !Array.isArray(incoming.modules)) throw new Error('The backup state is missing or damaged.');
      const previous = this.collectStorageSnapshot({ includeModules:true });
      const previousRecovery = { required:this.recoveryRequired, reason:this.recoveryReason, fresh:this.freshInstallAllowed };
      try {
        const createdAt = now();
        const sourceMeta = payload.activeProfile && typeof payload.activeProfile === 'object' ? payload.activeProfile : {};
        const profileId = String(sourceMeta.profileId || '').trim() || uuid();
        const displayName = String(sourceMeta.displayName || 'Restored Profile').trim() || 'Restored Profile';
        const profileMeta = {
          profileId,
          displayName,
          color:sourceMeta.color || '#0f766e',
          kind:sourceMeta.kind || 'personal',
          setupComplete:true,
          createdAt:sourceMeta.createdAt || createdAt,
          updatedAt:createdAt,
          lastUsedAt:createdAt,
          migrationStatus:'external-backup-recovery',
          avatarType:['initials','emoji','image'].includes(sourceMeta.avatarType) ? sourceMeta.avatarType : 'initials',
          avatarValue:sourceMeta.avatarValue == null ? '' : String(sourceMeta.avatarValue)
        };
        this.device = { schemaVersion:1, activeProfileId:profileId, profiles:[profileMeta], migration:{ id:'external-backup-recovery', migratedAt:createdAt } };
        this.shared = this.defaultShared();
        this.activeProfile = this.defaultProfileData(profileId);
        this.recoveryRequired = false;
        this.recoveryReason = '';
        this.freshInstallAllowed = false;
        this.saveCombinedState(incoming);
        if (!this.loadCurrentStorage()) throw new Error('The restored profile could not be read back.');
        try { this.createSafetyBackup('after-external-backup-recovery', { force:true }); }
        catch (error) { console.warn('The restored backup was verified, but a second local checkpoint could not be created.', error); }
        return true;
      } catch (error) {
        Object.keys(this.collectStorageSnapshot({ includeModules:true })).forEach(key => this.storage.removeItem(key));
        Object.entries(previous).forEach(([key, value]) => this.storage.setItem(key, value));
        this.recoveryRequired = previousRecovery.required;
        this.recoveryReason = previousRecovery.reason;
        this.freshInstallAllowed = previousRecovery.fresh;
        throw new Error(`Backup recovery failed and the previous browser data was kept: ${error.message}`);
      }
    }

    normalizeProfileMetadata() {
      const palette = ['#7b3f00','#2563eb','#15803d','#7e22ce','#be123c','#0f766e'];
      let changed = false;
      (this.device?.profiles || []).forEach((profile, index) => {
        if (!profile.color) { profile.color = palette[index % palette.length]; changed = true; }
        if (!profile.kind) { profile.kind = 'personal'; changed = true; }
        if (!profile.avatarType) { profile.avatarType = profile.kind === 'household' ? 'emoji' : 'initials'; changed = true; }
        if (profile.avatarValue === undefined) { profile.avatarValue = profile.kind === 'household' ? '🏠' : ''; changed = true; }
        if (profile.setupComplete === undefined) { profile.setupComplete = profile.migrationStatus !== 'migrated-from-v0.9'; changed = true; }
        if (profile.displayName === 'Primary Profile') { profile.displayName = 'My Profile'; changed = true; }
      });
      if (changed) this.storage.setItem(DEVICE_KEY, JSON.stringify(this.device));
    }

    normalizeProfileData(data) {
      const normalized = data || this.defaultProfileData(this.device?.activeProfileId || uuid());
      if (!Array.isArray(normalized.personalRecipes)) {
        normalized.personalRecipes = clone(normalized.personalModule?.recipes || []);
      }
      if (!normalized.householdRecipes || typeof normalized.householdRecipes !== 'object' || Array.isArray(normalized.householdRecipes)) normalized.householdRecipes = {};
      delete normalized.personalModule;
      normalized.schemaVersion = 2;
      normalized.favorites = [...new Set((Array.isArray(normalized.favorites) ? normalized.favorites : []).filter(key => typeof key === 'string' && key))];
      const normalizedRatings = {};
      if (normalized.ratings && typeof normalized.ratings === 'object' && !Array.isArray(normalized.ratings)) {
        Object.entries(normalized.ratings).forEach(([recipeKey, entry]) => {
          const value = Math.round(Number(typeof entry === 'number' ? entry : entry?.value));
          if (!Number.isFinite(value) || value < 1 || value > 5) return;
          const updatedAt = typeof entry === 'object' && entry && Number.isFinite(Date.parse(entry.updatedAt)) ? entry.updatedAt : null;
          normalizedRatings[recipeKey] = { value, updatedAt };
        });
      }
      normalized.ratings = normalizedRatings;
      normalized.nutritionEstimates = normalized.nutritionEstimates && typeof normalized.nutritionEstimates === 'object' && !Array.isArray(normalized.nutritionEstimates) ? normalized.nutritionEstimates : {};
      normalized.manualCrossLinks = Array.isArray(normalized.manualCrossLinks)
        ? normalized.manualCrossLinks.filter(link => link?.id && link?.sourceKey && link?.targetKey && link.sourceKey !== link.targetKey && ['ingredient','pairing'].includes(link.type))
        : [];
      normalized.mealPlans = normalized.mealPlans && typeof normalized.mealPlans === 'object' && !Array.isArray(normalized.mealPlans) ? normalized.mealPlans : {};
      normalized.mealPlannerPreferences = normalized.mealPlannerPreferences && typeof normalized.mealPlannerPreferences === 'object' && !Array.isArray(normalized.mealPlannerPreferences)
        ? normalized.mealPlannerPreferences : { template:{}, recipes:{} };
      normalized.mealPlannerPreferences.template = normalized.mealPlannerPreferences.template && typeof normalized.mealPlannerPreferences.template === 'object' ? normalized.mealPlannerPreferences.template : {};
      normalized.mealPlannerPreferences.recipes = normalized.mealPlannerPreferences.recipes && typeof normalized.mealPlannerPreferences.recipes === 'object' ? normalized.mealPlannerPreferences.recipes : {};
      normalized.mealPlanHistory = Array.isArray(normalized.mealPlanHistory) ? normalized.mealPlanHistory.slice(-400) : [];
      normalized.pantryItems = Array.isArray(normalized.pantryItems) ? normalized.pantryItems : [];
      return normalized;
    }

    markProfileUsed(profileId) {
      const meta = this.device?.profiles?.find(profile => profile.profileId === profileId);
      if (meta) meta.lastUsedAt = now();
    }

    migrateLegacy() {
      let legacy = null;
      try { legacy = JSON.parse(this.storage.getItem(LEGACY_KEY)); } catch {}
      const profileId = uuid();
      const createdAt = now();
      this.device = {
        schemaVersion:1,
        activeProfileId:profileId,
        profiles:[{ profileId, displayName:'My Profile', color:'#7b3f00', kind:'personal', setupComplete:!legacy, createdAt, updatedAt:createdAt, migrationStatus: legacy ? 'migrated-from-v0.9' : 'local-only', avatarType:'initials', avatarValue:'' }],
        migration:{ id:'single-state-to-profiles-v1', migratedAt:createdAt, sourceKey:LEGACY_KEY, legacyFound:!!legacy }
      };
      this.shared = this.defaultShared();
      this.activeProfile = this.defaultProfileData(profileId);
      if (legacy?.modules) {
        this.shared.modules = clone(legacy.modules.filter(module => module.moduleId !== 'my-recipes'));
        this.shared.moduleSources = clone(legacy.moduleSources || {});
        this.shared.timers = clone((legacy.timers || []).map(timer => ({ ...timer, profileId: timer.profileId || profileId })));
        this.shared.backupMeta = clone(legacy.backupMeta || {});
        this.activeProfile.personalRecipes = clone(legacy.modules.find(module => module.moduleId === 'my-recipes')?.recipes || []);
        for (const key of ['favorites','recipeNotes','nutritionEstimates','hiddenRecipes','customCategories','shoppingList','regularItems','pantryItems','stores','settings','ratings','learnedStorePreferences','learnedShoppingGroups','learnedAisles','manualCrossLinks','mealPlans','mealPlannerPreferences','mealPlanHistory']) {
          if (legacy[key] !== undefined) this.activeProfile[key] = clone(legacy[key]);
        }
      }
      this.persistAll();
      this.createSafetyBackup('engine-update', { force:true });
      this.optimizeStorage();
    }

    readProfile(profileId) {
      try { return JSON.parse(this.storage.getItem(PROFILE_PREFIX + profileId)); } catch { return null; }
    }

    persistAll() {
      if (this.recoveryRequired) throw new Error('Saved data is unavailable. Serenity Kitchen is in read-only recovery mode and will not create or overwrite a blank profile.');
      this.shared.updatedAt = now();
      this.activeProfile.updatedAt = now();
      const writes = [
        [DEVICE_KEY, JSON.stringify(this.device)],
        [SHARED_KEY, JSON.stringify(this.shared)],
        [PROFILE_PREFIX + this.activeProfile.profileId, JSON.stringify(this.activeProfile)]
      ];
      const previous = new Map(writes.map(([key]) => [key, this.storage.getItem(key)]));
      try {
        writes.forEach(([key, value]) => this.writeAndVerify(key, value));
      } catch (error) {
        writes.forEach(([key]) => {
          const value = previous.get(key);
          if (value === null) this.storage.removeItem(key); else this.storage.setItem(key, value);
        });
        throw new Error(`Save failed and was rolled back: ${error.message}`);
      }
      if (!this.durable) this.mirrorToIndexedDB().catch(error => console.warn('IndexedDB mirror unavailable; local fallback remains active.', error));
    }

    loadActiveState() {
      const personalRecipes = clone(this.activeProfile.personalRecipes || []);
      const personal = personalRecipes.length ? { schemaVersion:1, moduleId:'my-recipes', name:'My Recipes', publisher:'Serenity Kitchen user', version:'1.0.0', description:'Recipes created or edited in Serenity Kitchen.', license:'Personal', enabled:true, recipes:personalRecipes } : null;
      return {
        modules: [...clone(this.shared.modules || []), ...(personal ? [personal] : [])],
        householdRecipes: clone(this.activeProfile.householdRecipes || {}),
        favorites: clone(this.activeProfile.favorites || []),
        recipeNotes: clone(this.activeProfile.recipeNotes || {}),
        nutritionEstimates: clone(this.activeProfile.nutritionEstimates || {}),
        hiddenRecipes: clone(this.activeProfile.hiddenRecipes || []),
        customCategories: clone(this.activeProfile.customCategories || []),
        timers: clone(this.shared.timers || []),
        shoppingList: clone(this.activeProfile.shoppingList || []),
        regularItems: clone(this.activeProfile.regularItems || []),
        pantryItems: clone(this.activeProfile.pantryItems || []),
        stores: clone(this.activeProfile.stores || ['Unassigned','Costco','Walmart']),
        moduleSources: clone(this.shared.moduleSources || {}),
        settings: clone(this.activeProfile.settings || {}),
        backupMeta: clone(this.shared.backupMeta || {}),
        ratings: clone(this.activeProfile.ratings || {}),
        learnedStorePreferences: clone(this.activeProfile.learnedStorePreferences || {}),
        learnedShoppingGroups: clone(this.activeProfile.learnedShoppingGroups || {}),
        learnedAisles: clone(this.activeProfile.learnedAisles || {}),
        manualCrossLinks: clone(this.activeProfile.manualCrossLinks || []),
        mealPlans: clone(this.activeProfile.mealPlans || {}),
        mealPlannerPreferences: clone(this.activeProfile.mealPlannerPreferences || { template:{}, recipes:{} }),
        mealPlanHistory: clone(this.activeProfile.mealPlanHistory || [])
      };
    }

    saveCombinedState(state) {
      this.shared.modules = clone((state.modules || []).filter(module => module.moduleId !== 'my-recipes'));
      this.shared.moduleSources = clone(state.moduleSources || {});
      this.shared.timers = clone((state.timers || []).map(timer => ({ ...timer, profileId: timer.profileId || this.device.activeProfileId })));
      this.shared.backupMeta = clone(state.backupMeta || {});
      this.activeProfile.personalRecipes = clone((state.modules || []).find(module => module.moduleId === 'my-recipes')?.recipes || []);
      this.activeProfile.householdRecipes = clone(state.householdRecipes || {});
      for (const key of ['favorites','recipeNotes','nutritionEstimates','hiddenRecipes','customCategories','shoppingList','regularItems','pantryItems','stores','settings','ratings','learnedStorePreferences','learnedShoppingGroups','learnedAisles','manualCrossLinks','mealPlans','mealPlannerPreferences','mealPlanHistory']) {
        this.activeProfile[key] = clone(state[key] ?? this.activeProfile[key]);
      }
      this.persistAll();
    }

    saveHouseholdState(state, collections = []) {
      if (this.recoveryRequired) throw new Error('Saved data is unavailable. Serenity Kitchen is in read-only recovery mode and will not create or overwrite a blank profile.');
      const included = new Set(collections);
      const next = { ...this.activeProfile, updatedAt:now() };
      if (included.has('shopping-list')) {
        for (const key of ['shoppingList','regularItems','stores','learnedStorePreferences','learnedShoppingGroups','learnedAisles']) next[key] = clone(state[key] ?? this.activeProfile[key]);
      }
      if (included.has('pantry')) next.pantryItems = clone(state.pantryItems || []);
      if (included.has('shopping-list') || included.has('pantry')) {
        next.favorites = clone(state.favorites ?? this.activeProfile.favorites ?? []);
        next.settings = clone(state.settings ?? this.activeProfile.settings ?? {});
      }
      if (included.has('recipes')) {
        next.personalRecipes = clone((state.modules || []).find(module => module.moduleId === 'my-recipes')?.recipes || []);
        next.householdRecipes = clone(state.householdRecipes || {});
      }
      if (included.has('meal-plans')) {
        for (const key of ['mealPlans','mealPlannerPreferences','mealPlanHistory']) next[key] = clone(state[key] ?? this.activeProfile[key]);
      }
      const key = PROFILE_PREFIX + next.profileId;
      const previous = this.storage.getItem(key);
      try { this.writeAndVerify(key, JSON.stringify(next)); }
      catch (error) {
        if (previous === null) this.storage.removeItem(key); else this.storage.setItem(key, previous);
        throw new Error(`Save failed and was rolled back: ${error.message}`);
      }
      this.activeProfile = next;
      if (!this.durable) this.mirrorToIndexedDB().catch(error => console.warn('IndexedDB mirror unavailable; local fallback remains active.', error));
    }

    getActiveProfileMeta() { return clone(this.device.profiles.find(p => p.profileId === this.device.activeProfileId)); }
    listProfiles() { return clone(this.device.profiles); }

    applyActiveProfileMeta(source = {}) {
      const meta = this.device.profiles.find(profile => profile.profileId === this.device.activeProfileId);
      if (!meta) throw new Error('The active profile could not be found.');
      const name = String(source.displayName || meta.displayName).trim();
      if (name) meta.displayName = name;
      if (source.color) meta.color = String(source.color);
      if (source.kind) meta.kind = String(source.kind);
      if (['initials','emoji','image'].includes(source.avatarType)) meta.avatarType = source.avatarType;
      if (source.avatarValue !== undefined) meta.avatarValue = source.avatarValue == null ? '' : String(source.avatarValue);
      meta.setupComplete = source.setupComplete !== false;
      meta.updatedAt = now();
      return clone(meta);
    }

    createProfile(displayName, options = {}) {
      const name = String(displayName || '').trim();
      if (!name) throw new Error('Enter a profile name.');
      const profileId = uuid(); const createdAt = now();
      const palette = ['#7b3f00','#2563eb','#15803d','#7e22ce','#be123c','#0f766e'];
      const kind = options.kind || 'personal';
      const meta = { profileId, displayName:name, color:options.color || palette[this.device.profiles.length % palette.length], kind, avatarType:options.avatarType || (kind === 'household' ? 'emoji' : 'initials'), avatarValue:options.avatarValue ?? (kind === 'household' ? '🏠' : ''), setupComplete:true, createdAt, updatedAt:createdAt, migrationStatus:'local-only', lastUsedAt:createdAt };
      const data = this.defaultProfileData(profileId);
      this.storage.setItem(PROFILE_PREFIX + profileId, JSON.stringify(data));
      this.device.profiles.push(meta); this.persistAll();
      return clone(meta);
    }

    duplicateProfile(profileId, displayName) {
      const sourceMeta = this.device.profiles.find(p => p.profileId === profileId);
      const sourceData = profileId === this.activeProfile.profileId ? this.activeProfile : this.readProfile(profileId);
      if (!sourceMeta || !sourceData) throw new Error('Profile not found.');
      const copy = this.createProfile(displayName || `${sourceMeta.displayName} Copy`, { color:sourceMeta.color, kind:'personal', avatarType:sourceMeta.avatarType, avatarValue:sourceMeta.avatarValue });
      const data = this.normalizeProfileData(clone(sourceData));
      data.profileId = copy.profileId; data.createdAt = now(); data.updatedAt = data.createdAt;
      this.storage.setItem(PROFILE_PREFIX + copy.profileId, JSON.stringify(data));
      this.persistAll();
      return copy;
    }

    completeProfileSetup(profileId, displayName) {
      const meta = this.device.profiles.find(p => p.profileId === profileId);
      if (!meta) throw new Error('Profile not found.');
      const name = String(displayName || '').trim();
      if (name) meta.displayName = name;
      meta.setupComplete = true; meta.updatedAt = now(); this.persistAll();
    }

    renameProfile(profileId, displayName) {
      const name = String(displayName || '').trim(); if (!name) throw new Error('Enter a profile name.');
      const meta = this.device.profiles.find(p => p.profileId === profileId); if (!meta) throw new Error('Profile not found.');
      meta.displayName = name; meta.updatedAt = now(); this.persistAll();
    }


    updateProfile(profileId, changes = {}) {
      const meta = this.device.profiles.find(p => p.profileId === profileId);
      if (!meta) throw new Error('Profile not found.');
      const name = String(changes.displayName ?? meta.displayName).trim();
      if (!name) throw new Error('Enter a profile name.');
      meta.displayName = name;
      if (changes.color) meta.color = String(changes.color);
      if (['initials','emoji','image'].includes(changes.avatarType)) meta.avatarType = changes.avatarType;
      meta.avatarValue = changes.avatarValue == null ? '' : String(changes.avatarValue);
      meta.updatedAt = now();
      this.persistAll();
      return clone(meta);
    }

    switchProfile(profileId) {
      if (!this.device.profiles.some(p => p.profileId === profileId)) throw new Error('Profile not found.');
      this.device.activeProfileId = profileId;
      this.markProfileUsed(profileId);
      this.storage.setItem(DEVICE_KEY, JSON.stringify(this.device));
    }

    deleteProfile(profileId) {
      if (this.device.profiles.length <= 1) throw new Error('Serenity Kitchen must keep at least one profile.');
      if (profileId === this.device.activeProfileId) throw new Error('Switch to another profile before deleting this one.');
      this.device.profiles = this.device.profiles.filter(p => p.profileId !== profileId);
      this.storage.removeItem(PROFILE_PREFIX + profileId); this.persistAll();
    }

    exportProfile(profileId = this.device.activeProfileId) {
      const meta = this.device.profiles.find(p => p.profileId === profileId);
      const data = profileId === this.activeProfile.profileId ? this.activeProfile : this.readProfile(profileId);
      if (!meta || !data) throw new Error('Profile not found.');
      return { format:'kitchen-companion-profile', schemaVersion:2, exportedAt:now(), profile:clone(meta), data:this.normalizeProfileData(clone(data)) };
    }

    importProfile(payload, mode = 'add-copy') {
      if (!payload || payload.format !== 'kitchen-companion-profile' || !payload.profile || !payload.data) throw new Error('This is not a valid Serenity Kitchen profile export.');
      const incomingData = this.normalizeProfileData(clone(payload.data));
      const existing = this.device.profiles.find(profile => profile.profileId === payload.profile.profileId);
      if (existing && mode === 'replace') {
        const wasActive = existing.profileId === this.device.activeProfileId;
        existing.displayName = String(payload.profile.displayName || existing.displayName).trim() || existing.displayName;
        existing.color = payload.profile.color || existing.color;
        existing.kind = payload.profile.kind || existing.kind;
        existing.avatarType = payload.profile.avatarType || existing.avatarType || 'initials';
        existing.avatarValue = payload.profile.avatarValue ?? existing.avatarValue ?? '';
        existing.updatedAt = now();
        incomingData.profileId = existing.profileId;
        incomingData.updatedAt = now();
        this.storage.setItem(PROFILE_PREFIX + existing.profileId, JSON.stringify(incomingData));
        if (wasActive) this.activeProfile = incomingData;
        this.persistAll();
        return clone(existing);
      }
      const importedName = String(payload.profile.displayName || 'Imported Profile').trim() || 'Imported Profile';
      const meta = this.createProfile(existing ? `${importedName} Imported` : importedName, { color:payload.profile.color, kind:payload.profile.kind || 'personal', avatarType:payload.profile.avatarType, avatarValue:payload.profile.avatarValue });
      incomingData.profileId = meta.profileId;
      incomingData.createdAt = now(); incomingData.updatedAt = incomingData.createdAt;
      this.storage.setItem(PROFILE_PREFIX + meta.profileId, JSON.stringify(incomingData));
      this.persistAll();
      return meta;
    }

    profileSummary(profileId) {
      const data = profileId === this.activeProfile.profileId ? this.activeProfile : this.readProfile(profileId);
      return { personalRecipes:(data?.personalRecipes || data?.personalModule?.recipes || []).length, favorites:data?.favorites?.length || 0, notes:Object.keys(data?.recipeNotes || {}).length, hidden:data?.hiddenRecipes?.length || 0, ratings:Object.keys(data?.ratings || {}).length, shoppingItems:data?.shoppingList?.length || 0, stores:(data?.stores || []).filter(x => x && x !== 'Unassigned').length };
    }

    async mirrorToIndexedDB(options = {}) {
      if (!('indexedDB' in window)) return;
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains('appMeta')) db.createObjectStore('appMeta');
          if (!db.objectStoreNames.contains('profiles')) db.createObjectStore('profiles', { keyPath:'profileId' });
          if (!db.objectStoreNames.contains('profileData')) db.createObjectStore('profileData', { keyPath:'profileId' });
          if (!db.objectStoreNames.contains('modules')) db.createObjectStore('modules', { keyPath:'moduleId' });
          if (!db.objectStoreNames.contains('recoverySnapshots')) db.createObjectStore('recoverySnapshots', { keyPath:'id' });
        };
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      });
      await new Promise((resolve, reject) => {
        const stores = ['appMeta','profiles','profileData','modules','recoverySnapshots'];
        const tx = db.transaction(stores, 'readwrite');
        tx.objectStore('appMeta').put(clone(this.device), 'device');
        tx.objectStore('appMeta').put({ ...clone(this.shared), modules:undefined }, 'shared');
        this.device.profiles.forEach(profile => tx.objectStore('profiles').put(clone(profile)));
        this.device.profiles.forEach(profile => {
          const profileData = profile.profileId === this.activeProfile.profileId ? this.activeProfile : this.readProfile(profile.profileId);
          if (profileData) tx.objectStore('profileData').put({ ...clone(profileData), profileId:profile.profileId });
        });
        (this.shared.modules || []).forEach(module => tx.objectStore('modules').put(clone(module)));
        const snapshot = options.snapshot || this.collectStorageSnapshot({ includeModules:true });
        const fingerprint = this.semanticFingerprint(snapshot);
        const lastSnapshotAt = Number(this.shared?.backupMeta?.indexedDbSnapshotAt || 0);
        const lastFingerprint = this.shared?.backupMeta?.indexedDbSnapshotFingerprint || '';
        const due = Date.now() - lastSnapshotAt >= INDEXED_DB_SNAPSHOT_INTERVAL_MS;
        if (options.forceSnapshot || (due && fingerprint !== lastFingerprint)) {
          const entry = { id:uuid(), createdAt:now(), reason:options.reason || 'automatic-save', appVersion:APP_VERSION, fingerprint, snapshot };
          const store = tx.objectStore('recoverySnapshots');
          store.put(entry);
          const allRequest = store.getAll();
          allRequest.onsuccess = () => {
            (allRequest.result || []).sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(MAX_INDEXED_DB_SNAPSHOTS).forEach(item => store.delete(item.id));
          };
          this.shared.backupMeta = { ...(this.shared.backupMeta || {}), indexedDbSnapshotAt:Date.now(), indexedDbSnapshotFingerprint:fingerprint };
          tx.objectStore('appMeta').put({ ...clone(this.shared), modules:undefined }, 'shared');
        }
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
      db.close();
    }

    async createAutomaticRecoverySnapshot(reason = 'automatic') {
      const snapshot = this.collectStorageSnapshot({ includeModules:true });
      await this.mirrorToIndexedDB({ forceSnapshot:true, reason, snapshot });
      return true;
    }

    async recoverFromIndexedDB() {
      if (!this.recoveryRequired || !('indexedDB' in window)) return false;
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const upgradeDb = request.result;
          if (!upgradeDb.objectStoreNames.contains('appMeta')) upgradeDb.createObjectStore('appMeta');
          if (!upgradeDb.objectStoreNames.contains('profiles')) upgradeDb.createObjectStore('profiles', { keyPath:'profileId' });
          if (!upgradeDb.objectStoreNames.contains('profileData')) upgradeDb.createObjectStore('profileData', { keyPath:'profileId' });
          if (!upgradeDb.objectStoreNames.contains('modules')) upgradeDb.createObjectStore('modules', { keyPath:'moduleId' });
          if (!upgradeDb.objectStoreNames.contains('recoverySnapshots')) upgradeDb.createObjectStore('recoverySnapshots', { keyPath:'id' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('The local recovery mirror could not be opened.'));
      });
      try {
        const readStore = (storeName, mode = 'all') => new Promise((resolve, reject) => {
          if (!db.objectStoreNames.contains(storeName)) { resolve(mode === 'all' ? [] : null); return; }
          const tx = db.transaction(storeName, 'readonly');
          const request = mode === 'all' ? tx.objectStore(storeName).getAll() : tx.objectStore(storeName).get(mode);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        const [mirroredDevice, mirroredShared, profileMetas, profileData, modules, snapshots] = await Promise.all([
          readStore('appMeta', 'device'), readStore('appMeta', 'shared'), readStore('profiles'), readStore('profileData'), readStore('modules'), readStore('recoverySnapshots')
        ]);
        let boundProfileId = '';
        try { boundProfileId = JSON.parse(this.storage.getItem('serenityKitchen.sync.v1') || '{}').profileId || ''; } catch {}
        const dataById = new Map((profileData || []).filter(item => item?.profileId).map(item => [item.profileId, item]));
        const metaById = new Map((profileMetas || []).filter(item => item?.profileId).map(item => [item.profileId, item]));
        const preferredId = [boundProfileId, mirroredDevice?.activeProfileId].find(id => id && dataById.has(id));
        const activeProfileId = preferredId || [...dataById.keys()][0];
        if (!activeProfileId || !mirroredShared) {
          const latest = (snapshots || []).sort((a,b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).find(item => item?.snapshot);
          if (!latest) return false;
          this.validateStorageSnapshot(latest.snapshot);
          Object.entries(latest.snapshot).forEach(([key, value]) => this.writeAndVerify(key, value));
          return true;
        }
        const recoveredMetas = [...dataById.keys()].map(profileId => metaById.get(profileId) || {
          profileId, displayName:profileId === activeProfileId ? 'Recovered Profile' : 'Recovered Profile', color:'#0f766e', kind:'personal',
          setupComplete:true, createdAt:now(), updatedAt:now(), migrationStatus:'indexeddb-recovery', avatarType:'initials', avatarValue:''
        });
        const recoveredDevice = { ...(mirroredDevice || {}), schemaVersion:1, activeProfileId, profiles:recoveredMetas };
        const recoveredShared = { ...mirroredShared, modules:Array.isArray(modules) ? modules : [] };
        this.writeAndVerify(DEVICE_KEY, JSON.stringify(recoveredDevice));
        this.writeAndVerify(SHARED_KEY, JSON.stringify(recoveredShared));
        dataById.forEach((data, profileId) => this.writeAndVerify(PROFILE_PREFIX + profileId, JSON.stringify(data)));
        return true;
      } finally { db.close(); }
    }
  }

  window.KCProfileStore = KCProfileStore;
})();

