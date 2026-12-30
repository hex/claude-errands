// ABOUTME: Stores a question the agent of the job named on the command line cannot go on without, as the message server would.
import { storeMessage } from '../src/messages.ts'

storeMessage({ jobId: process.argv[2] ?? '', threadId: 'thread-a', turnId: 'turn-1', callId: 'call-ask', text: 'Which code should it be?', blocked: true })
