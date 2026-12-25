// A leaf module: code that must see every step that ends done registers here, and the database calls it after the write.
// It imports nothing, so the database can read it without a cycle.
export const stepDone = [];
