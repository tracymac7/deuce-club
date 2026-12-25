CREATE TABLE IF NOT EXISTS `pay_buyers` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`buyer` text NOT NULL,
	`pro_unlocked` integer NOT NULL DEFAULT 0,
	`pro_reference` text,
	`created` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `pay_buyers_buyer_unique` ON `pay_buyers` (`buyer`);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pay_limits` (
	`bucket` text PRIMARY KEY NOT NULL,
	`since` integer NOT NULL,
	`hits` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pay_orders` (
	`order_id` text PRIMARY KEY NOT NULL,
	`buyer` text NOT NULL,
	`sku` text NOT NULL,
	`cents` integer NOT NULL,
	`purchase` text NOT NULL,
	`redeem` text NOT NULL,
	`callback` text,
	`quota_unit` text,
	`price_version` text,
	`units` integer NOT NULL,
	`reason` text NOT NULL,
	`state` text NOT NULL,
	`created` integer NOT NULL,
	`attempted` integer,
	`granted` integer,
	`receipt` text,
	FOREIGN KEY (`buyer`) REFERENCES `pay_buyers`(`buyer`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `pay_orders_purchase_unique` ON `pay_orders` (`purchase`);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `pay_orders_redeem_unique` ON `pay_orders` (`redeem`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `order_buyer_idx` ON `pay_orders` (`buyer`, `created`);
