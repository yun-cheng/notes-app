package dev.notesapp.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** Pushes local changes and pulls remote ones, as the web app's `SyncEngine` and the Swift app's. */
class SyncEngine(private val repo: Repository, private val api: SyncApi) {
    enum class State { idle, syncing, offline, signedOut, error }

    data class Status(val state: State = State.idle, val pending: Int = 0, val lastSyncedAt: Long? = null, val problem: String? = null) {
        /** The last sync didn't get what's new. One where the server only refused a change of ours still did. */
        val couldNotSync: Boolean
            get() = state == State.offline || state == State.signedOut || (state == State.error && problem != null)

        val summary: String
            get() {
                val waiting = if (pending == 0) "" else "$pending ${if (pending == 1) "change" else "changes"} waiting"
                return when (state) {
                    State.syncing -> "Syncing…"
                    State.offline -> if (waiting.isEmpty()) "Offline" else "Offline, $waiting"
                    State.signedOut -> "Sign in again to sync"
                    State.error -> "Couldn't sync, will retry"
                    State.idle -> if (waiting.isEmpty()) "Synced" else waiting.replaceFirstChar { it.uppercase() }
                }
            }
    }

    private val _status = MutableStateFlow(Status())
    val status: StateFlow<Status> = _status
    private val running = Mutex()
    private val debounceLock = Any()
    @Volatile private var again = false
    @Volatile private var stopped = false
    private var debounce: Job? = null

    /** Syncs shortly after the latest local change. */
    fun schedule(scope: CoroutineScope, afterMs: Long = 1500) {
        synchronized(debounceLock) {
            if (stopped) return
            debounce?.cancel()
            val job = scope.launch(start = CoroutineStart.LAZY) {
                try {
                    delay(afterMs)
                    val self = coroutineContext[Job]
                    synchronized(debounceLock) {
                        if (debounce === self) debounce = null
                    }
                    sync()
                } finally {
                    val self = coroutineContext[Job]
                    synchronized(debounceLock) {
                        if (debounce === self) debounce = null
                    }
                }
            }
            debounce = job
            job.start()
        }
    }

    /** Returns once no sync is running (at once if none is). */
    suspend fun settled() = running.withLock { }

    /** Runs a sync. If one is already running, another follows it. */
    suspend fun sync() {
        if (stopped) return
        val self = currentCoroutineContext()[Job]
        synchronized(debounceLock) {
            val pendingDebounce = debounce
            if (pendingDebounce != null) {
                debounce = null
                if (pendingDebounce !== self) pendingDebounce.cancel()
            }
        }
        if (_status.value.state == State.signedOut) {
            // What's written meanwhile waits for the next sign-in, and is counted.
            runCatching { repo.pendingCount() }.onSuccess { _status.value = _status.value.copy(pending = it) }
            return
        }
        again = true
        running.withLock {
            while (again && !stopped && _status.value.state != State.signedOut) {
                again = false
                runOnce()
            }
        }
    }

    /** For signing out: no more syncs start, and this returns once the one running, if any, has finished. */
    suspend fun stop() {
        stopped = true
        synchronized(debounceLock) {
            debounce?.cancel()
            debounce = null
        }
        running.withLock { }
    }

    private suspend fun runOnce() {
        val previous = _status.value
        _status.value = previous.copy(state = State.syncing)
        var next = State.idle
        var synced = previous.lastSyncedAt
        var problem: String? = null
        try {
            // Replay offline vault creates/updates first, then refresh vaults/access BEFORE pushing cards
            // so `keyring.isEncrypted` and revoked/viewer roles are fresh before any card leaves the device.
            val refusedOps = flushVaultOps()
            coroutineScope {
                val vaults = async { api.vaults() }
                val access = api.shared()
                // Newly shared cards can be older than the cursor, so pull everything again when access grows.
                if (repo.applyAccess(vaults.await(), access.cards, access.vaults.orEmpty())) repo.setCursor(0)
                repo.putCommentCounts(access.comments.orEmpty())
                access.folders?.let { repo.putChatFolders(it) }
                access.notify_default?.let { repo.putNotifyDefault(it) }
            }
            val refused = push() + refusedOps
            pull()
            if (refused > 0) next = State.error else synced = System.currentTimeMillis()
        } catch (_: ApiError.Offline) {
            next = State.offline
        } catch (_: ApiError.SignedOut) {
            next = State.signedOut
        } catch (e: kotlinx.coroutines.CancellationException) {
            val restored = if (previous.state == State.syncing) State.idle else previous.state
            _status.value = previous.copy(state = restored)
            throw e
        } catch (e: Exception) {
            next = State.error
            problem = e.toString()
        }
        val pending = runCatching { repo.pendingCount() }.getOrDefault(0)
        _status.value = Status(next, pending, synced, problem)
    }

    /**
     * Replays queued offline vault creates, updates, and AI default changes before pushing cards. Returns how many the
     * server refused, so the sync shows it failed rather than looking done.
     */
    private suspend fun flushVaultOps(): Int {
        var refused = 0
        for (op in repo.pendingVaultOps()) {
            try {
                when (op.op) {
                    "create" -> {
                        val id = op.id ?: continue
                        val changes = (op.changes ?: continue).copy(id = id)
                        val saved = api.syncCreateVault(changes) ?: continue
                        repo.finishVaultOp(op, saved)
                    }
                    "update" -> {
                        val id = op.id ?: continue
                        val changes = op.changes ?: continue
                        val saved = api.syncUpdateVault(id, changes) ?: continue
                        repo.finishVaultOp(op, saved)
                    }
                    "ai_default" -> {
                        val access = op.ai_access ?: continue
                        val vaults = api.syncSetAiDefaultAccess(access) ?: continue
                        repo.finishVaultOp(op, allVaults = vaults)
                    }
                    "folders" -> {
                        val folders = op.folders ?: continue
                        api.syncSaveChatFolders(folders) ?: continue
                        repo.finishVaultOp(op)
                    }
                }
            } catch (e: ApiError.Offline) {
                throw e
            } catch (e: ApiError.SignedOut) {
                throw e
            } catch (e: ApiError.Status) {
                if (e.code !in 400..499) throw e
                if (op.op == "create" && e.code == 409 && op.id != null) {
                    val existing = runCatching { api.vaults().firstOrNull { it.id == op.id } }.getOrNull()
                    if (existing != null) {
                        repo.finishVaultOp(op, existing)
                        continue
                    }
                }
                refused++
                // A refused create stays queued: dropping it would take the space off this device, and every card
                // written in it with it. Any other change refused for good is dropped, and the next sync puts the
                // server's version back.
                if (op.op != "create") repo.finishVaultOp(op)
            }
        }
        return refused
    }

    /** Pushes until nothing is left that can be pushed. Returns how many records the server refused. */
    private suspend fun push(): Int {
        val refused = mutableSetOf<String>()
        while (true) {
            val batch = repo.pushable(PUSH_BATCH, refused)
            if (batch.isEmpty()) return refused.size
            val results = api.push(batch)
            val byId = batch.associateBy { it.id }
            var progressed = 0
            val seenIds = HashSet<String>(results.size)
            for (result in results) {
                val local = byId[result.id] ?: continue
                seenIds.add(local.id)
                when (result) {
                    is PushResult.Ok -> {
                        repo.markSynced(local.id, local.updated_at, result.seq)
                        progressed++
                    }
                    is PushResult.ClientWon -> {
                        repo.markSynced(local.id, local.updated_at, result.seq)
                        repo.saveConflictCopy(result.loser, local)
                        progressed++
                    }
                    // An edit made while the push was on its way is newer than what lost: it stays, and the next push settles it.
                    is PushResult.ServerWon -> {
                        if (repo.forceRemote(result.server, local.updated_at)) {
                            repo.saveConflictCopy(local, result.server)
                        }
                        progressed++
                    }
                    is PushResult.Retry -> {}
                    is PushResult.Refused -> {
                        val srv = result.server
                        if (srv != null) {
                            if (repo.forceRemote(srv, local.updated_at)) {
                                // Place the refused edit's conflict copy in the user's own writable vault (home = true)
                                // so it never bounces back into a read-only or onlyAdminsPost shared space.
                                repo.saveConflictCopy(local, srv, home = true)
                            }
                            progressed++
                        } else if (refused.add(local.id)) {
                            progressed++
                        }
                    }
                }
            }
            if (results.all { it is PushResult.Retry }) return refused.size
            // Guard against malformed/partial server responses omitting batch IDs so push never spins infinitely.
            if (progressed == 0 || seenIds.size < batch.size) {
                for (rec in batch) if (rec.id !in seenIds) refused.add(rec.id)
                if (progressed == 0) return refused.size
            }
        }
    }

    /**
     * Takes what changed on the server since the last pull, a page at a time, and puts it away a few pages at once
     * (`PULL_BATCH` cards), as the web does: each time cards are put away the app reads them all again, so a first sync
     * of thousands, page by page, would do so dozens of times over.
     */
    private suspend fun pull() {
        var (since, gen) = repo.cursorWithGen()
        while (true) {
            val records = LinkedHashMap<String, CardRecord>()
            val gone = LinkedHashSet<String>()
            var more: Boolean
            do {
                val page = api.pull(since)
                // A later page has the newer copy, and a card back after leaving this account's vaults stays.
                for (r in page.records) {
                    records[r.id] = r
                    gone.remove(r.id)
                }
                page.gone?.let { gone.addAll(it) }
                val advanced = page.next > since
                since = page.next
                more = page.more
                if (more && !advanced) {
                    throw IllegalStateException("Sync pull cursor did not advance (since=$since)")
                }
            } while (more && records.size < PULL_BATCH)
            repo.applyRemote(records.values.toList())
            if (gone.isNotEmpty()) repo.dropCards(gone.toList())
            if (!repo.advanceCursor(gen, since)) {
                // Another operation (e.g. joining a new space) reset the cursor to 0 while this page was in flight.
                val next = repo.cursorWithGen()
                since = next.first
                gen = next.second
                continue
            }
            if (!more) return
        }
    }

    companion object {
        /** How many pulled cards are put away at once, at most a page more (`pull`). */
        const val PULL_BATCH = 2000
    }
}
