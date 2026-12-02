// Use only fixture storage unless a test explicitly configures its own SSH target.
delete process.env.ORGBRAIN_WIKI_SSH_TARGET;
