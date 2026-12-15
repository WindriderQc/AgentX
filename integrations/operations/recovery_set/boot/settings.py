"""Environment for services in a shared disposable loopback namespace."""
PORTS = {"core": 3080, "benchmark": 3081, "rag": 3082, "data": 3083}
DB_NAME = "agentx_product"
MONGO_URI = "mongodb://127.0.0.1:27017/" + DB_NAME
QDRANT_URL = "http://127.0.0.1:6333"
HERMES_URL = "http://127.0.0.1:18801"
URLS = {k: f"http://127.0.0.1:{v}" for k, v in PORTS.items()}


def settings(service, secrets=None):
    """Only the named handoff tokens are accepted. Never pass host credentials."""
    if service == "benchmark-runner":
        return dict(NODE_ENV="production", RUNNER_JOBS_DIR="/jobs", RUNNER_WORK_DIR="/work")
    if service not in PORTS:
        raise ValueError("Unknown isolated service")
    env = dict(
        NODE_ENV="production", HOST="127.0.0.1", PORT=str(PORTS[service]),
        AGENTX_PROFILE="full", MONGODB_URI=MONGO_URI,
        AGENTX_ISOLATED_BOOT="1",
        CORE_URL=URLS["core"], CORE_PUBLIC_URL=URLS["core"],
        BENCHMARK_PUBLIC_URL=URLS["benchmark"] + "/benchmark",
        RAG_PUBLIC_URL=URLS["rag"] + "/rag", DATAAPI_PUBLIC_URL=URLS["data"],
    )
    if service in ("core", "benchmark"):
        env.update(OLLAMA_HOST="http://127.0.0.1:11434", OLLAMA_HOST_2="", OLLAMA_HOST_3="",
                   DATAAPI_BASE_URL=URLS["data"], AGENTX_DEFAULT_CHAT_MODEL="agentx-primary")
    if service in ("core", "rag"):
        env.update(QDRANT_URL=QDRANT_URL, AGENTX_RESTORE_REHEARSAL_ENABLED="false")
        token = (secrets or {}).get("OWNER_MAIL_RAG_TOKEN")
        if token:
            if not isinstance(token, str) or len(token) < 32:
                raise ValueError("OWNER_MAIL_RAG_TOKEN needs at least 32 characters")
            env["OWNER_MAIL_RAG_TOKEN"] = token
    if service == "core":
        env.update(
            BENCHMARK_SERVICE_URL=URLS["benchmark"], RAG_SERVICE_URL=URLS["rag"],
            BACKUP_SCHEDULE_ENABLED="false", BACKUP_SCHEDULE_CRON="",
            AGENTX_RUNTIME_BRIDGES_ENABLED="false", AGENTX_PRINTER_VISION_ENABLED="false",
            NETWORK_DEVICE_WATCH_MS="0", PIN_DRIFT_CHECK_MS="0", OPS_WATCH_MS="0",
            MEMORY_NOTE_RETENTION_DAYS="0", TRANSCRIPTIONS_ENABLED="false",
            ALERT_TELEGRAM_ENABLED="false", ROUNDTABLE_RUNTIME_PARTICIPANTS_ENABLED="false",
            HOUSEHOLD_BRAIN_ENABLED="false", HOUSEHOLD_BRAIN_FAMILY="false",
            HOUSEHOLD_VOICE_WARMUP="false", HOUSEHOLD_FAMILY_PROMPT_PRIME="false",
            HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY="true", HOUSEHOLD_DEFAULT_LANGUAGE="fr",
            PERSONAL_CONVERSATION_WORK_MODE="off", PERSONAL_CONVERSATION_QUESTIONS_ENABLED="false",
            HOUSEHOLD_CONVERSATION_BACKEND="agentx", HOUSEHOLD_FAMILY_CONVERSATION_BACKEND="agentx",
        )
        token = (secrets or {}).get("HOUSEHOLD_HERMES_TOKEN")
        if token:
            if not isinstance(token, str):
                raise ValueError("HOUSEHOLD_HERMES_TOKEN must be a string")
            env.update(HOUSEHOLD_HERMES_TOKEN=token, HOUSEHOLD_HERMES_URL=HERMES_URL,
                       HOUSEHOLD_HERMES_ASSISTANT_NAME="Nestor",
                       HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND="hermes")
    elif service == "benchmark":
        env.update(BENCHMARK_HARNESS_ENABLED="false", HOST_TEST_WARMUP="false",
                   BENCHMARK_CODE_RUNNER="volume", BENCHMARK_CODE_RUNNER_JOBS_DIR="/jobs",
                   JUDGE_DEFAULTS_PATH="/app/config-data/judge-host-defaults.json")
    elif service == "rag":
        # The restored embedding_profile _id=active takes precedence over this seed.
        env.update(CORE_PROXY_URL=URLS["core"], VECTOR_STORE_TYPE="qdrant",
                   QDRANT_COLLECTION="isolated_embeddings",
                   QDRANT_OWNER_MAIL_COLLECTION="agentx_owner_mail",
                   EMBEDDING_PROVIDER="core-proxy", EMBEDDING_MODEL="agentx-primary",
                   EMBEDDING_DIMENSION="1024", RAG_INGESTION_POLICY_PATH="/config/rag-ingestion-policy.json")
    elif service == "data":
        env.update(CORE_PROXY_URL=URLS["core"], MONGO_URL=MONGO_URI, MONGO_DB_NAME=DB_NAME,
                   USE_MONGO_MEMORY="false", DATA_BACKGROUND_JOBS_ENABLED="false",
                   LIVEDATA_EC_WEATHER_PREPARE_ENABLED="false", MQTT_BROKER_URL="",
                   DATA_EXPORT_DIR="/data/exports")
    return env
