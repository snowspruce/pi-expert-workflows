export const migrations = [
	{ id: 1, name: "create_users", up(db) { db.log.push("up:create_users"); db.tables.add("users"); }, down(db) { db.log.push("down:create_users"); db.tables.delete("users"); } },
	{ id: 2, name: "add_email", up(db) { db.log.push("up:add_email"); db.columns.push("users.email"); }, down(db) { db.log.push("down:add_email"); db.columns = db.columns.filter((c) => c !== "users.email"); } },
	{ id: 3, name: "create_orders", up(db) { db.log.push("up:create_orders"); db.tables.add("orders"); }, down(db) { db.log.push("down:create_orders"); db.tables.delete("orders"); } },
];
