// The pikuka.memory plugin on the page: the proposal request's form (a yes or no, the default form for an answer
// of one boolean) and the plugin's texts. No view of its own: a place's Settings shows the lesson kind's fields.
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { requestForm } from "@earendil-works/pi-roam/v1/web";
import { Proposal } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	requestForm(self, Proposal);
	self.contribute(Translations, messages.translations);
});
