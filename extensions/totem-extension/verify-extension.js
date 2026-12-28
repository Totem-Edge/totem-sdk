#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

console.log('🔍 Totem Extension Verification\n');

let errors = [];
let warnings = [];

// Check 1: Verify dist directory structure
function checkDistStructure() {
    console.log('📁 Checking dist directory structure...');
    
    const distPath = path.join(__dirname, 'dist');
    if (!fs.existsSync(distPath)) {
        errors.push('❌ dist directory does not exist');
        return;
    }
    
    const requiredFiles = [
        'manifest.json',
        'index.html', 
        'background.js',
        'content-script.js',
        'popup.js',
        'notify.js'
    ];
    
    const requiredDirs = [
        'icons'
    ];
    
    for (const file of requiredFiles) {
        const filePath = path.join(distPath, file);
        if (!fs.existsSync(filePath)) {
            errors.push(`❌ Missing required file: ${file}`);
        } else {
            console.log(`✅ ${file} exists`);
        }
    }
    
    for (const dir of requiredDirs) {
        const dirPath = path.join(distPath, dir);
        if (!fs.existsSync(dirPath)) {
            errors.push(`❌ Missing required directory: ${dir}`);
        } else {
            console.log(`✅ ${dir}/ directory exists`);
        }
    }
}

// Check 2: Validate manifest.json
function checkManifest() {
    console.log('\n📄 Validating manifest.json...');
    
    try {
        const manifestPath = path.join(__dirname, 'dist', 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        
        // Check critical fields
        if (manifest.manifest_version !== 3) {
            errors.push('❌ Manifest version should be 3');
        }
        
        if (!manifest.name || !String(manifest.name).startsWith('Totem')) {
            errors.push('❌ Extension name should start with "Totem"');
        }
        
        // Check file paths are correct (no "dist/" or "src/" prefixes)
        if (manifest.background?.service_worker !== 'background.js') {
            errors.push(`❌ Background service_worker path incorrect: ${manifest.background?.service_worker}`);
        }
        
        if (manifest.action?.default_popup !== 'popup.html') {
            errors.push(`❌ Default popup path incorrect: ${manifest.action?.default_popup}`);
        }
        
        const contentScript = manifest.content_scripts?.[0]?.js?.[0];
        if (contentScript !== 'content-script.js') {
            errors.push(`❌ Content script path incorrect: ${contentScript}`);
        }
        
        console.log('✅ Manifest structure valid');
        console.log(`✅ Name: ${manifest.name}`);
        console.log(`✅ Version: ${manifest.version}`);
        console.log(`✅ Background: ${manifest.background?.service_worker}`);
        console.log(`✅ Popup: ${manifest.action?.default_popup}`);
        
    } catch (err) {
        errors.push(`❌ Failed to parse manifest.json: ${err.message}`);
    }
}

// Check 3: Validate HTML file
function checkHTML() {
    console.log('\n🌐 Validating index.html...');
    
    try {
        const htmlPath = path.join(__dirname, 'dist', 'index.html');
        const html = fs.readFileSync(htmlPath, 'utf8');
        
        if (!html.includes('<div id="root">')) {
            errors.push('❌ HTML missing root div element');
        }
        
        if (!html.includes('popup.js')) {
            errors.push('❌ HTML missing popup.js script reference');
        }
        
        if (!html.includes('width: 340px') || !html.includes('height: 520px')) {
            warnings.push('⚠️  HTML might not have correct extension dimensions');
        }
        
        console.log('✅ HTML structure valid');
        
    } catch (err) {
        errors.push(`❌ Failed to read index.html: ${err.message}`);
    }
}

// Check 3b: Validate popup.html body class matches a sizing rule in popup.css.
// A mismatch (e.g. `class="production"` with only `body.production-chrome`
// rules) leaves the popup with no width and it collapses to a thin strip.
function checkPopupSizing() {
    console.log('\n📐 Validating popup viewport sizing (popup.html <-> popup.css)...');

    const targets = [
        { html: 'popup.html', css: 'popup.css' },
        { html: 'scanner.html', css: 'scanner.css' },
    ];

    for (const { html: htmlName, css: cssName } of targets) {
        const htmlPath = path.join(__dirname, 'dist', htmlName);
        const cssPath = path.join(__dirname, 'dist', cssName);
        if (!fs.existsSync(htmlPath) || !fs.existsSync(cssPath)) {
            warnings.push(`⚠️  Missing ${htmlName} or ${cssName} for sizing check`);
            continue;
        }

        const html = fs.readFileSync(htmlPath, 'utf8');
        const css = fs.readFileSync(cssPath, 'utf8');

        const bodyMatch = html.match(/<body\b[^>]*\bclass\s*=\s*"([^"]*)"/i);
        if (!bodyMatch) {
            warnings.push(`⚠️  ${htmlName} body has no class; expected a "production" sizing hook`);
            continue;
        }
        const classes = bodyMatch[1].split(/\s+/).filter(Boolean);

        // Every class on <body> that the CSS defines a `body.<class> { ... }`
        // block for must set a width; and at least one body class must produce a
        // width declaration, or the popup has no intrinsic size.
        const sized = classes.some((cls) => {
            const re = new RegExp(`body\\.${cls.replace(/[-]/g, '\\-')}\\s*\\{([^}]*)\\}`, 'g');
            let m;
            while ((m = re.exec(css)) !== null) {
                if (/\bwidth\s*:/.test(m[1])) return true;
            }
            return false;
        });

        if (!sized) {
            errors.push(
                `❌ ${htmlName} <body class="${bodyMatch[1]}"> matches no CSS body rule with a width in ${cssName}. ` +
                `The popup will collapse. Add a base rule (e.g. body.production { width: var(--viewport-chrome); }).`,
            );
        } else {
            console.log(`✅ ${htmlName} body class "${bodyMatch[1]}" is sized by ${cssName}`);
        }
    }
}

// Check 4: Validate JavaScript bundle sizes
function checkBundleSizes() {
    console.log('\n📦 Checking bundle sizes...');
    
    const jsFiles = ['background.js', 'popup.js', 'content-script.js', 'notify.js'];
    
    for (const file of jsFiles) {
        const filePath = path.join(__dirname, 'dist', file);
        if (fs.existsSync(filePath)) {
            const stats = fs.statSync(filePath);
            const sizeKB = Math.round(stats.size / 1024);
            console.log(`✅ ${file}: ${sizeKB} KB`);
            
            if (sizeKB > 1000) {
                warnings.push(`⚠️  ${file} is quite large (${sizeKB} KB)`);
            }
        }
    }
}

// Check 5: Validate icons
function checkIcons() {
    console.log('\n🎨 Checking icons...');
    
    const iconSizes = ['16', '48', '128'];
    const iconsDir = path.join(__dirname, 'dist', 'icons');
    
    for (const size of iconSizes) {
        const iconPath = path.join(iconsDir, `icon-${size}.png`);
        if (fs.existsSync(iconPath)) {
            console.log(`✅ icon-${size}.png exists`);
        } else {
            errors.push(`❌ Missing icon-${size}.png`);
        }
    }
    
    // Check logo
    const logoPath = path.join(iconsDir, 'logo.png');
    if (fs.existsSync(logoPath)) {
        console.log('✅ logo.png exists');
    } else {
        errors.push('❌ Missing logo.png');
    }
}

// Check 6: Reject Chrome Web Store dynamic-code and overbroad permission patterns.
function checkStoreSafety() {
    console.log('\n🛡️  Checking Chrome Web Store safety...');

    const distPath = path.join(__dirname, 'dist');
    const forbidden = [
        { name: 'new Function', re: /new Function\s*\(/ },
        { name: 'eval(', re: /\beval\s*\(/ },
        { name: 'return require', re: /return require/ },
        { name: 'importScripts', re: /importScripts/ },
    ];

    function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (entry.name.endsWith('.js')) {
                const source = fs.readFileSync(full, 'utf8');
                for (const rule of forbidden) {
                    if (rule.re.test(source)) {
                        errors.push(`❌ Forbidden Store pattern "${rule.name}" in ${path.relative(distPath, full)}`);
                    }
                }
            }
        }
    }
    walk(distPath);

    const manifest = JSON.parse(fs.readFileSync(path.join(distPath, 'manifest.json'), 'utf8'));
    for (const permission of ['tabs', 'activeTab']) {
        if ((manifest.permissions || []).includes(permission)) {
            errors.push(`❌ Overbroad permission still requested: ${permission}`);
        }
    }

    const matches = manifest.content_scripts?.flatMap((cs) => cs.matches || []) || [];
    const excludes = manifest.content_scripts?.flatMap((cs) => cs.exclude_matches || []) || [];
    if (matches.includes('<all_urls>')) {
        errors.push('❌ Content script still uses <all_urls>');
    }
    if (!excludes.some((m) => m.includes('chromewebstore.google.com'))) {
        errors.push('❌ Chrome Web Store origin is not excluded from content scripts');
    }

    if (errors.length === 0) {
        console.log('✅ No dynamic-code patterns or forbidden permissions found');
    }
}

// Run all checks
checkDistStructure();
checkManifest();
checkHTML();
checkPopupSizing();
checkBundleSizes();
checkIcons();
checkStoreSafety();

// Summary
console.log('\n📊 Verification Summary:');
console.log(`✅ Checks passed: ${errors.length === 0 ? 'All' : 'Some'}`);

if (warnings.length > 0) {
    console.log('\n⚠️  Warnings:');
    warnings.forEach(warning => console.log(`   ${warning}`));
}

if (errors.length > 0) {
    console.log('\n❌ Errors found:');
    errors.forEach(error => console.log(`   ${error}`));
    console.log('\n🚨 Extension may not load correctly in Chrome!');
    process.exit(1);
} else {
    console.log('\n🎉 Extension verification successful!');
    console.log('📋 Ready to load in Chrome:');
    console.log('   1. Open chrome://extensions/');
    console.log('   2. Enable Developer mode');
    console.log('   3. Click "Load unpacked"');
    console.log('   4. Select: packages/totem-extension/dist');
}