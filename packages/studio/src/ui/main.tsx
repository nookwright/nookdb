import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-ext-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-ext-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-sans/latin-ext-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-ext-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '@fontsource/ibm-plex-mono/latin-600.css';
import '@fontsource/big-shoulders-display/latin-900';
import '@fontsource/big-shoulders-display/latin-ext-900';
import '@fontsource/architects-daughter/latin-400.css';
import './styles.css';
import { render } from 'preact';
import { describeError } from '../source/errors.js';
import { App } from './app.js';
import { Logo } from './components/bits.js';
import { boot } from './boot.js';

function Failed({ message }: { message: string }) {
  return (
    <div class="boot">
      <div class="sheet">
        <div class="brand" style={{ marginBottom: '10px' }}>
          <Logo />
          <b>nookdb</b>
          <span class="hand">studio</span>
        </div>
        <span class="hand">could not connect</span>
        <div class="err">{message}</div>
        <p class="muted" style={{ fontSize: '0.86rem' }}>
          Is the <code>nookdb studio</code> command still running? Its URL changes every time it
          starts.
        </p>
      </div>
    </div>
  );
}

const root = document.getElementById('app')!;
boot(window)
  .then(({ source, info, schema }) => {
    render(<App source={source} info={info} schema={schema} />, root);
    window.addEventListener('beforeunload', () => source.close());
  })
  .catch((err: unknown) => render(<Failed message={describeError(err)} />, root));
