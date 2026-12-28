// The ids of the engine's own test and planted tickets. A leaf: the questions and the npm setup records both read it.
const TEST_TICKET = /^(?:press-test|planted-pages|planted-chat-.*)$/;
export const isTestTicket = ticket => TEST_TICKET.test(String(ticket ?? ''));
