"""Scoped, idempotent mail DNS provisioning."""
import base64
import hashlib
import hmac
import json
import os
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote
from urllib.request import Request, urlopen

import dns.resolver
import dns.zone

repair_lock = threading.Lock()


def zone_txt_records(domain, zone_text):
    zone = dns.zone.from_text('$TTL 600\n' + zone_text, origin=domain + '.', check_origin=False)
    return {name.to_text(): ''.join(part.decode() for part in record.strings)
            for name, node in zone.nodes.items()
            for rdataset in node.rdatasets if rdataset.rdtype == 16
            for record in rdataset}


class AliDNS:
    def call(self, action, **params):
        key = os.environ.get('ALIDNS_ACCESS_KEY_ID')
        secret = os.environ.get('ALIDNS_ACCESS_KEY_SECRET')
        if not key or not secret:
            raise ValueError('DNS_CREDENTIALS_MISSING')
        query = dict(Action=action, AccessKeyId=key, Format='JSON', Version='2015-01-09',
                     SignatureMethod='HMAC-SHA1', SignatureVersion='1.0',
                     SignatureNonce=str(uuid.uuid4()),
                     Timestamp=datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'), **params)
        canonical = '&'.join(quote(k, safe='~') + '=' + quote(str(query[k]), safe='~') for k in sorted(query))
        signature = base64.b64encode(hmac.new((secret + '&').encode(),
            ('GET&%2F&' + quote(canonical, safe='~')).encode(), hashlib.sha1).digest()).decode()
        request = Request('https://alidns.aliyuncs.com/?' + canonical + '&Signature=' + quote(signature, safe='~'))
        with urlopen(request, timeout=15) as response:
            result = json.load(response)
        if result.get('Code'):
            raise ValueError('DNS_PROVIDER_REQUEST_FAILED')
        return result

    def records(self, domain):
        records = []
        page = 1
        while True:
            data = self.call('DescribeDomainRecords', DomainName=domain, PageNumber=page, PageSize=500)
            records.extend(data.get('DomainRecords', {}).get('Record', []))
            if len(records) >= int(data.get('TotalCount', 0)):
                return records
            page += 1

    def ensure(self, domain, name, kind, value, records, priority=None):
        matches = [r for r in records if r['RR'] == name and r['Type'] == kind]
        if kind == 'TXT' and name == '@':
            matches = [r for r in matches if r['Value'].lower().startswith('v=spf1')]
        if len(matches) > 1:
            raise ValueError('DNS_CONFLICTING_RECORDS')
        current = matches[0] if matches else None
        if current and current['Value'].rstrip('.') == value.rstrip('.') and (priority is None or current.get('Priority') == priority):
            if current.get('Status') != 'ENABLE':
                self.call('SetDomainRecordStatus', RecordId=current['RecordId'], Status='Enable')
            return False
        params = dict(RR=name, Type=kind, Value=value, TTL=current['TTL'] if current else 600)
        if priority is not None:
            params['Priority'] = priority
        if current:
            self.call('UpdateDomainRecord', RecordId=current['RecordId'], Line=current.get('Line', 'default'), **params)
            if current.get('Status') != 'ENABLE':
                self.call('SetDomainRecordStatus', RecordId=current['RecordId'], Status='Enable')
        else:
            self.call('AddDomainRecord', DomainName=domain, **params)
        return True


def configure_mail_dns(domain, zone_text, check):
    if check not in {'mx', 'spf', 'dkim', 'dmarc'}:
        raise ValueError('DNS_CHECK_UNSUPPORTED')
    nameservers = [str(item).lower().rstrip('.') for item in dns.resolver.resolve(domain, 'NS', lifetime=10)]
    if not nameservers or not all(name.endswith('.hichina.com') for name in nameservers):
        raise ValueError('DNS_PROVIDER_NOT_CONFIGURED')
    provider = AliDNS()
    records = provider.records(domain)
    expected = zone_txt_records(domain, zone_text)
    changes = []
    if check == 'mx':
        changes = [('@', 'MX', 'mail2.willech.com', 10)]
    elif check == 'spf':
        existing = [r['Value'] for r in records if r['RR'] == '@' and r['Type'] == 'TXT' and r['Value'].lower().startswith('v=spf1')]
        if len(existing) > 1:
            raise ValueError('DNS_CONFLICTING_RECORDS')
        tokens = (existing[0] if existing else 'v=spf1 ~all').split()
        if not any(token.lower() in {'mx', '+mx'} for token in tokens):
            tokens.insert(1, 'mx')
        changes = [('@', 'TXT', ' '.join(tokens), None)]
    elif check == 'dmarc':
        existing = [r['Value'] for r in records if r['RR'] == '_dmarc' and r['Type'] == 'TXT']
        if len(existing) > 1 or (existing and not existing[0].lower().startswith('v=dmarc1')):
            raise ValueError('DNS_CONFLICTING_RECORDS')
        changes = [('_dmarc', 'TXT', existing[0] if existing else 'v=DMARC1; p=none', None)]
    else:
        changes = [(name, 'TXT', value, None) for name, value in expected.items()
                   if '._domainkey' in name and value.lower().startswith('v=dkim1')]
        if not changes:
            raise ValueError('DKIM_KEYS_UNAVAILABLE')
    changed = 0
    backup_dir = Path(__file__).parent / 'data' / 'dns-backups'
    backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    backup_path = backup_dir / (str(uuid.uuid4()) + '.json')
    with open(os.open(backup_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as backup:
        json.dump({'domain': domain, 'check': check, 'records': records}, backup)
    for name, kind, value, priority in changes:
        changed += provider.ensure(domain, name, kind, value, records, priority)
    return {'changed_records': changed, 'checked_records': len(changes)}
