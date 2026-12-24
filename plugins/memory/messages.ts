// The pikuka.memory plugin's texts people read: its ticks' labels, its titles, its request's wording.

import { memoryPlugin } from "./plugin.ts";

export const messages = memoryPlugin.messages({
	en: {
		kindTitle: "Lesson",
		tickRead: "Read",
		tickWrite: "Write",
		tickEdit: "Edit",
		requestTitle: "Memory proposal",
		waiting: "Waiting for a person with Edit to approve this memory proposal",
	},
});
