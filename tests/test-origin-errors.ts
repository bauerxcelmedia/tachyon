import { afterEach, expect, jest, test } from '@jest/globals';
import { readFileSync } from 'fs';
import { S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { handler } from '../src/lambda-handler';
import * as images from '../src/lib';
import fixture from './events/animated-gif.json';

const event = { ...fixture, rawPath: '/uploads/fixture.jpg', queryStringParameters: { w: '100' } };
const jpeg = readFileSync( __dirname + '/images/hdr.jpg' );

async function request() {
	const stream = {
		metadata: { statusCode: 0, headers: {} as Record<string, string> },
		setContentType: jest.fn(), write: jest.fn<(body: Buffer | string) => void>(), end: jest.fn(),
	};
	await handler( event, stream );
	expect( stream.end ).toHaveBeenCalledTimes( 1 );
	return stream;
}

function miss() {
	jest.spyOn( images, 'getS3File' ).mockRejectedValue( { Code: 'NoSuchKey' } );
	return jest.spyOn( S3Client.prototype, 'send' ).mockResolvedValue( {} as never );
}

afterEach( () => { jest.restoreAllMocks(); } );

test( 'origin 502 is not a cacheable image; the same URL recovers', async () => {
	const put = miss();
	const fetch = jest.spyOn( globalThis, 'fetch' )
		.mockResolvedValueOnce( new Response( null, { status: 502 } ) )
		.mockResolvedValueOnce( new Response( new Uint8Array( jpeg ) ) );
	const failed = await request();
	expect( failed.metadata.statusCode ).toBe( 502 );
	expect( failed.metadata.headers['Cache-Control'] ).toBe( 'no-store' );
	expect( put ).not.toHaveBeenCalled();
	const recovered = await request();
	expect( recovered.metadata.statusCode ).toBe( 200 );
	expect( recovered.metadata.headers['Content-Type'] ).toBe( 'image/webp' );
	const body = recovered.write.mock.calls[0][0] as Buffer;
	expect( ( await sharp( body ).raw().toBuffer( { resolveWithObject: true } ) ).info.width ).toBe( 100 );
	expect( put ).toHaveBeenCalledTimes( 1 );
	expect( fetch.mock.calls[1][0] ).toBe( fetch.mock.calls[0][0] );
	expect( fetch.mock.calls[0][1] ).toMatchObject( {
		headers: { 'User-Agent': 'AreMedia-Tachyon/1.0' }, signal: expect.any( AbortSignal ),
	} );
} );

test( 'origin timeout sends 504 without storing an image', async () => {
	const put = miss();
	const controller = new AbortController();
	jest.spyOn( AbortSignal, 'timeout' ).mockReturnValue( controller.signal );
	jest.spyOn( globalThis, 'fetch' ).mockImplementation( async ( _, init ) => {
		expect( init?.signal ).toBe( controller.signal );
		controller.abort();
		throw controller.signal.reason;
	} );
	expect( ( await request() ).metadata.statusCode ).toBe( 504 );
	expect( put ).not.toHaveBeenCalled();
} );

test( 'a failed body read sends 502 without storing an image', async () => {
	const put = miss();
	const response = new Response();
	jest.spyOn( response, 'arrayBuffer' ).mockRejectedValue( new TypeError( 'Connection reset' ) );
	jest.spyOn( globalThis, 'fetch' ).mockResolvedValue( response );
	expect( ( await request() ).metadata.statusCode ).toBe( 502 );
	expect( put ).not.toHaveBeenCalled();
} );

test( 'a missing original still returns 404', async () => {
	const put = miss();
	jest.spyOn( globalThis, 'fetch' ).mockResolvedValue( new Response( null, { status: 404 } ) );
	expect( ( await request() ).metadata.statusCode ).toBe( 404 );
	expect( put ).not.toHaveBeenCalled();
} );
