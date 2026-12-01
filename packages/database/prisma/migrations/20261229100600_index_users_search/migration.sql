CREATE INDEX CONCURRENTLY "users_search_trgm_idx" ON "users" USING gin ("fullName" gin_trgm_ops, "email" gin_trgm_ops, "phone" gin_trgm_ops, "username" gin_trgm_ops, "employeeCode" gin_trgm_ops);
