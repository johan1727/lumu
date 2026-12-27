-- Keep operational, customer-derived, and internal learning data behind the
-- server API. These tables are accessed with the server's service_role client.
DO $$
DECLARE
    table_name text;
    private_tables text[] := ARRAY[
        'ai_memory',
        'click_events',
        'dropship_orders',
        'dropship_products',
        'llm_analysis_log',
        'price_history',
        'query_intent_memory',
        'rate_limits',
        'webhook_events'
    ];
BEGIN
    FOREACH table_name IN ARRAY private_tables LOOP
        EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', table_name);
        EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', table_name);
    END LOOP;
END;
$$;
