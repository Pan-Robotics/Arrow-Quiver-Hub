CREATE TABLE `missionFences` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`missionId` integer NOT NULL,
	`sequence` integer NOT NULL,
	`kind` text NOT NULL,
	`inclusion` integer NOT NULL,
	`vertices` text,
	`centerLatitude` real,
	`centerLongitude` real,
	`radius` real,
	FOREIGN KEY (`missionId`) REFERENCES `missions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `missionFences_missionId_idx` ON `missionFences` (`missionId`);--> statement-breakpoint
CREATE TABLE `missionRallyPoints` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`missionId` integer NOT NULL,
	`sequence` integer NOT NULL,
	`latitude` real NOT NULL,
	`longitude` real NOT NULL,
	`altitude` real NOT NULL,
	`label` text,
	FOREIGN KEY (`missionId`) REFERENCES `missions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `missionRallyPoints_missionId_idx` ON `missionRallyPoints` (`missionId`);--> statement-breakpoint
CREATE TABLE `missionTemplates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`category` text DEFAULT 'custom' NOT NULL,
	`waypoints` text NOT NULL,
	`defaultAltitude` real DEFAULT 30 NOT NULL,
	`defaultSpeed` real DEFAULT 5 NOT NULL,
	`createdBy` integer,
	`createdAt` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `missionWaypoints` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`missionId` integer NOT NULL,
	`sequence` integer NOT NULL,
	`command` integer DEFAULT 16 NOT NULL,
	`latitude` real NOT NULL,
	`longitude` real NOT NULL,
	`altitude` real NOT NULL,
	`frame` text DEFAULT 'relative' NOT NULL,
	`holdTime` real DEFAULT 0 NOT NULL,
	`speed` real,
	`label` text,
	FOREIGN KEY (`missionId`) REFERENCES `missions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `missionWaypoints_missionId_idx` ON `missionWaypoints` (`missionId`);--> statement-breakpoint
CREATE TABLE `missions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`droneId` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`defaultAltitude` real DEFAULT 30 NOT NULL,
	`defaultSpeed` real DEFAULT 5 NOT NULL,
	`rtlAfterMission` integer DEFAULT true NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`uploadedPlanHash` text,
	`uploadedAt` integer,
	`lastJobId` integer,
	`lastError` text,
	`createdBy` integer,
	`createdAt` integer NOT NULL,
	`updatedAt` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `missions_droneId_idx` ON `missions` (`droneId`);